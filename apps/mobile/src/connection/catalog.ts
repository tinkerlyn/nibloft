import { mobileDiscoverySchema } from "../reuse/contracts";
import { readPluginCatalog } from "../plugins/fallback/catalog";
import { boundedText } from "./authorization";
import type { Catalog } from "./credentials";
import { ConnectionError, record } from "./errors";
import { type AccountIdentity, isAccountRecoveryReason, profileKey, validInstanceId, validIssuer, validUserId } from "./types";
import { normalizeServerUrl } from "./urls";

function decodeIdentity(value: unknown): AccountIdentity {
  const { issuer, instanceId, userId } = record(value);
  if (!validIssuer(issuer) || !validInstanceId(instanceId) || !validUserId(userId)) throw new ConnectionError("catalog_corrupt");
  return { issuer, instanceId, userId };
}

export function decodeCatalog(raw: string | null): Catalog {
  if (raw === null) return { version: 1, profiles: [], accounts: [] };
  if (raw.length > 16 * 1024 * 1024) throw new ConnectionError("catalog_corrupt");
  let value: Record<string, unknown>;
  try {
    value = record(JSON.parse(raw));
  } catch {
    throw new ConnectionError("catalog_corrupt");
  }
  if (value.version !== undefined && value.version !== 1) throw new ConnectionError("catalog_version");
  if (!Array.isArray(value.profiles) || !Array.isArray(value.accounts)) throw new ConnectionError("catalog_corrupt");
  const profiles: Catalog["profiles"] = value.profiles.map((entry: unknown) => {
    const { profile, retired } = record(entry);
    const { issuer, instanceId, contractVersion, descriptor: rawDescriptor, spaceTour, plugins: rawPlugins } = record(profile);
    const descriptor = record(rawDescriptor);
    if (
      !validIssuer(issuer) ||
      !validInstanceId(instanceId) ||
      typeof retired !== "boolean" ||
      !Number.isSafeInteger(contractVersion) ||
      typeof descriptor.issuer !== "string"
    )
      throw new ConnectionError("catalog_corrupt");
    const parsed = mobileDiscoverySchema.safeParse({ ...descriptor, issuer: new URL(issuer).origin });
    if (
      !parsed.success ||
      parsed.data.instanceId !== instanceId ||
      typeof contractVersion !== "number" ||
      contractVersion < parsed.data.minContractVersion ||
      contractVersion > parsed.data.contractVersion
    )
      throw new ConnectionError("catalog_corrupt");
    try {
      if (normalizeServerUrl(descriptor.issuer, true) !== issuer) throw new Error();
    } catch {
      throw new ConnectionError("catalog_corrupt");
    }
    const plugins = readPluginCatalog(rawPlugins);
    return {
      profile: { issuer, instanceId, contractVersion, descriptor: { ...parsed.data, issuer: descriptor.issuer }, ...(spaceTour === true && { spaceTour: true as const }), ...(plugins && { plugins }) },
      retired,
    };
  });
  const keys = new Set(profiles.map(({ profile }) => profileKey(profile)));
  const accounts: Catalog["accounts"] = value.accounts.map((entry: unknown) => {
    const {
      identity: rawIdentity,
      status,
      displayName,
      recoveryPending,
      deletionIntent,
      deletionProbeAfter,
      deletionDiscardReviewed,
      deletedElsewhere,
      deletionDisproved,
    } = record(entry);
    const identity = decodeIdentity(rawIdentity);
    if ((status !== "active" && status !== "signed_out" && status !== "needs_sign_in") || !keys.has(profileKey(identity)))
      throw new ConnectionError("catalog_corrupt");
    const name = boundedText(displayName, 120);
    return {
      identity,
      status,
      ...(name && { displayName: name }),
      ...(isAccountRecoveryReason(recoveryPending) && { recoveryPending }),
      ...((deletionIntent === "pending" || deletionIntent === "confirmed") && { deletionIntent }),
      ...(deletionIntent === "confirmed" && deletionDiscardReviewed === true && deletionDisproved !== true && { deletionDiscardReviewed }),
      ...(status !== "active" && deletedElsewhere === true && { deletedElsewhere }),
      ...((status !== "active" || deletionIntent === "confirmed") && deletionDisproved === true && { deletionDisproved }),
      ...(deletionIntent === "pending" &&
        typeof deletionProbeAfter === "number" &&
        Number.isSafeInteger(deletionProbeAfter) &&
        deletionProbeAfter > 0 && {
          deletionProbeAfter,
        }),
    };
  });
  let pendingAuthorization;
  if (value.pendingAuthorization !== undefined) {
    const { id, identity: rawIdentity, displayName } = record(value.pendingAuthorization);
    const identity = decodeIdentity(rawIdentity);
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || !keys.has(profileKey(identity))) throw new ConnectionError("catalog_corrupt");
    const name = boundedText(displayName, 120);
    pendingAuthorization = { id, identity, ...(name && { displayName: name }) };
  }
  return { version: 1, profiles, accounts, pendingAuthorization };
}
