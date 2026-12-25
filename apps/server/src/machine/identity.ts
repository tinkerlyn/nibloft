import { t } from "@nibloft/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { DbLike } from "../db/index.js";
import { users } from "../db/schema.js";
import { ssoIdentities } from "../db/sso-schema.js";
import { guestsAllowed, isGuest } from "../guests.js";
import { HttpError } from "../http.js";
import { entraIssuer, entraTenant, guid, isEntra } from "../sso.js";

export const identityCheckInput = z.strictObject({
  issuer: z.string().min(1).max(301), // The 300-character configured issuer can be advertised with a final slash.
  subject: z.string().min(1).max(255),
  clientId: z.string().min(1).max(300),
});

export type AccountIdentity = z.infer<typeof identityCheckInput>;

/** The exact issuers an identity can carry at the provider set now, if this is its client. Empty for any other client. */
function providerIssuers(app: FastifyInstance, clientId: string): string[] {
  const provider = app.sso.get();
  if (!provider?.hasSecret || provider.clientId !== clientId) return [];
  // The provider may advertise its issuer with a final slash, which the settings leave out.
  if (!isEntra(provider.issuer)) return [provider.issuer, `${provider.issuer}/`];
  const tenant = entraTenant(provider.issuer);
  return tenant ? [entraIssuer(tenant)] : [];
}

/** Refuses an identity whose issuer or client isn't the one of the provider set now. */
export function requireCurrentProvider(app: FastifyInstance, { issuer, clientId }: AccountIdentity): string[] {
  const issuers = providerIssuers(app, clientId);
  if (!issuers.includes(issuer)) throw new HttpError(409, "identity_provider_mismatch", t("error.invalidInput"));
  return issuers;
}

/** Refuses an identity that can't be given to a new account. Call it in the transaction that makes the account. */
export function requireNewIdentity(app: FastifyInstance, tx: DbLike, identity: AccountIdentity): void {
  const issuers = requireCurrentProvider(app, identity);
  const { issuer, subject } = identity;
  // Sign-in never yields these, so the account could not be reached: blank subjects, and anything but Entra's object ID.
  if (!subject.trim() || (isEntra(issuer) && (!guid.test(subject) || subject !== subject.toLowerCase()))) {
    throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  }
  const taken = tx
    .select({ userId: ssoIdentities.userId })
    .from(ssoIdentities)
    .where(and(inArray(ssoIdentities.issuer, issuers), eq(ssoIdentities.subject, subject)))
    .get();
  if (taken) throw new HttpError(409, "identity_taken", t("error.invalidInput"));
}

export function matchesAccountIdentity(app: FastifyInstance, accountId: string, { issuer, subject, clientId }: AccountIdentity): boolean {
  // SSO settings, the account and its binding must agree in the same SQLite read snapshot.
  return app.db.transaction((tx) => {
    if (!providerIssuers(app, clientId).includes(issuer)) return false;

    const account = tx
      .select({ role: users.role })
      .from(ssoIdentities)
      .innerJoin(users, eq(users.id, ssoIdentities.userId))
      .where(and(eq(users.id, accountId), eq(users.disabled, false), eq(ssoIdentities.issuer, issuer), eq(ssoIdentities.subject, subject)))
      .get();
    return !!account && (!isGuest(account) || guestsAllowed(tx));
  });
}
