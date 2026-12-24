import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { users } from "../db/schema.js";
import { ssoIdentities } from "../db/sso-schema.js";
import { guestsAllowed, isGuest } from "../guests.js";
import { entraIssuer, entraTenant, isEntra } from "../sso.js";

export const identityCheckInput = z.strictObject({
  issuer: z.string().min(1).max(301), // The 300-character configured issuer can be advertised with a final slash.
  subject: z.string().min(1).max(255),
  clientId: z.string().min(1).max(300),
});

export function matchesAccountIdentity(app: FastifyInstance, accountId: string, { issuer, subject, clientId }: z.infer<typeof identityCheckInput>): boolean {
  // SSO settings, the account and its binding must agree in the same SQLite read snapshot.
  return app.db.transaction((tx) => {
    const provider = app.sso.get();
    if (!provider?.hasSecret || provider.clientId !== clientId) return false;
    if (isEntra(provider.issuer)) {
      const tenant = entraTenant(provider.issuer);
      if (!tenant || issuer !== entraIssuer(tenant)) return false;
    } else if (issuer !== provider.issuer && issuer !== `${provider.issuer}/`) return false;

    const account = tx
      .select({ role: users.role })
      .from(ssoIdentities)
      .innerJoin(users, eq(users.id, ssoIdentities.userId))
      .where(and(eq(users.id, accountId), eq(users.disabled, false), eq(ssoIdentities.issuer, issuer), eq(ssoIdentities.subject, subject)))
      .get();
    return !!account && (!isGuest(account) || guestsAllowed(tx));
  });
}
