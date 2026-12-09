import type { AccountConnection, AccountIdentity, ProfileConnection } from "./types";
import { containsUrl, parseWebUrl } from "./urls";

export type LinkDispatch =
  | { kind: "account"; account: AccountIdentity; url: string }
  | { kind: "ambiguous"; accounts: readonly AccountIdentity[]; url: string }
  | { kind: "add_server"; issuer: string; url: string }
  | { kind: "select_account"; issuer: string; url: string }
  | { kind: "none" };

/** Resolve a content link using the known profile boundaries, with no network or current-account fallback. */
export function dispatchLink(input: string, profiles: readonly ProfileConnection[], accounts: readonly AccountConnection[]): LinkDispatch {
  if (input.length > 8_192) return { kind: "none" };
  let page: URL;
  try {
    if (input.startsWith("nibloft:")) {
      const link = new URL(input);
      if (input.split("?")[0] !== "nibloft://open" || link.hash) return { kind: "none" };
      const targets = link.searchParams.getAll("url");
      if (targets.length !== 1) return { kind: "none" };
      input = targets[0];
    }
    page = parseWebUrl(input);
  } catch {
    return { kind: "none" };
  }
  if (page.origin === "https://nibloft.com" && page.pathname === "/ipad/callback") return { kind: "none" };
  const candidates = profiles.filter(({ profile }) => containsUrl(profile.issuer, page));
  if (!candidates.length) return { kind: "add_server", issuer: page.origin, url: page.href };
  const specificity = Math.max(...candidates.map(({ profile }) => profile.issuer.length));
  const matching = candidates.filter(({ profile }) => profile.issuer.length === specificity);
  const eligible = accounts
    .filter(
      ({ identity, state }) =>
        state !== "server_identity_changed" &&
        matching.some(
          ({ profile, state }) => state !== "server_identity_changed" && profile.issuer === identity.issuer && profile.instanceId === identity.instanceId,
        ),
    )
    .map(({ identity }) => identity);
  if (eligible.length > 1) return { kind: "ambiguous", accounts: eligible, url: page.href };
  if (eligible.length === 1) return { kind: "account", account: eligible[0], url: page.href };
  return { kind: "select_account", issuer: matching[0].profile.issuer, url: page.href };
}
