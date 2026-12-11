import { t, type SetupInput } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { audit } from "./audit.js";
import type { DbLike } from "./db/index.js";
import { HttpError } from "./http.js";
import { requestLocale } from "./i18n.js";
import { getInstanceSettings, saveInstanceSettings } from "./settings.js";
import { insertUser } from "./users.js";

export function browserNeedsSetup(db: DbLike) {
  return !db.get(sql`SELECT 1 FROM users LIMIT 1`);
}

export function deviceNeedsSetup(db: DbLike) {
  return !db.get(sql`SELECT id FROM mobile_first_run WHERE id = 1`);
}

export function expireBootstrapReply(db: DbLike, now: number): void {
  db.run(sql`
    UPDATE mobile_first_run SET payload_hash = NULL, proof_hash = NULL, outcome = NULL
    WHERE id = 1 AND expires_at <= ${now} AND outcome IS NOT NULL
  `);
}

export const alreadySetup = () => new HttpError(409, "already_setup", t("error.alreadySetup"));

/** Check and create within the caller's immediate transaction. The first user insert closes setup. */
export function createFirstAdministrator(tx: DbLike, req: FastifyRequest, input: SetupInput, passwordHash: string, atomic: boolean) {
  if (!browserNeedsSetup(tx)) throw alreadySetup();
  const user = insertUser(tx, { ...input, passwordHash, role: "admin", emailVerified: true, locale: input.locale ?? requestLocale(req) });
  saveInstanceSettings(tx, { ...getInstanceSettings(tx), setupPending: true });
  audit(tx, req, { action: "account.created", actor: user, details: { via: "setup", role: "admin" } }, { atomic });
  return user;
}
