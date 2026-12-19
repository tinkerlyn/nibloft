import { profileKey, type AccountConnection, type AccountIdentity, type ServerProfile } from "../../connection/types";
import { DEFAULT_APP_NAME } from "../../reuse/i18n";

/** Name the account like the account switcher, and the server by its name, never by raw IDs alone. */
export function recoveryAccountLabel(
  identity: AccountIdentity,
  accounts: readonly Pick<AccountConnection, "identity" | "displayName">[],
  profiles: readonly { profile: ServerProfile }[],
) {
  // Compare the fields directly: a label must never fail to render.
  const account = accounts.find(
    ({ identity: other }) => other.issuer === identity.issuer && other.instanceId === identity.instanceId && other.userId === identity.userId,
  );
  const profile = profiles.find((entry) => profileKey(entry.profile) === profileKey(identity))?.profile;
  const branding = profile?.descriptor.branding.name;
  let host = identity.issuer;
  try {
    host = new URL(identity.issuer).host;
  } catch {
    // Keep the stored address.
  }
  const server = branding && branding !== DEFAULT_APP_NAME ? branding + " (" + host + ")" : host;
  return (account?.displayName ?? identity.userId) + " · " + server;
}
