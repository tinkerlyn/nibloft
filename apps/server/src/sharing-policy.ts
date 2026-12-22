import { t } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DbLike } from "./db/index.js";
import { guestWorkspaceAllowedSql } from "./guest-policy-sql.js";
import { HttpError } from "./http.js";
import { effectivePolicy, workspaceScope } from "./policy.js";
import { policyMessage } from "./policy-messages.js";
import { getInstanceSettings } from "./settings.js";

/**
 * What the policy of whoever owns a space says about the three ways of sharing it with people outside: public pages,
 * public forms and guests (policy.ts holds the values; here they are enforced). A switch that is off ("false", at the
 * owner or in the instance ceiling) stops creating, enabling and using, including through links, invitations and
 * grants that already exist; what it never stops is a signed-in person's ordinary access where page permissions allow
 * it, and taking sharing back (removing a link, a form, a share or an invitation). A switch nobody set (undefined) or
 * set to "true" allows, so an instance without any policy behaves as it always did.
 */

export type SharingFeature = "publicLinks" | "publicForms" | "guests";

/** The effective setting for the owner of a space: false = off, true = set on, undefined = nobody said anything. */
export function featureSetting(db: DbLike, workspaceId: string, feature: SharingFeature): boolean | undefined {
  try {
    return effectivePolicy(db, workspaceScope(db, workspaceId)).features[feature];
  } catch (err) {
    // A space or an owner that is gone has no policy to apply.
    if (err instanceof HttpError && err.statusCode === 404) return undefined;
    throw err;
  }
}

export function featureAllowed(db: DbLike, workspaceId: string, feature: SharingFeature): boolean {
  if (feature !== "guests") return featureSetting(db, workspaceId, feature) !== false;
  // Guest permission checks also run while streaming SQLite rows. A single SELECT
  // keeps owner resolution and the decision together without opening a savepoint.
  return (
    db.get<{ allowed: number }>(sql`
    SELECT ${sql.raw(guestWorkspaceAllowedSql("target.id", "1"))} AS allowed FROM workspaces target
    WHERE target.id = ${workspaceId}
  `)?.allowed !== 0
  );
}

/** Refused to someone signed in who creates or enables what the owner's policy turned off. */
export const publicLinksOff = () => new HttpError(403, "public_links_off", policyMessage("public_links_off"));
export const publicFormsOff = () => new HttpError(403, "public_forms_off", policyMessage("public_forms_off"));

/**
 * What a visitor without an account reaches of a page or form whose owner has turned that off: the same "not found"
 * as for a link that was removed, so the answer says nothing more than that. Never kept by a browser or its offline
 * copy, and neither is anything else this visitor was given before (see `noStoreWhileManaged`).
 */
export const publicLinkUnavailable = () => new HttpError(404, "public_links_off", t("public.unavailableHelp"));
export const publicFormUnavailable = () => new HttpError(404, "public_forms_off", t("publicForm.notFound"));

/** Throws when the space's owner has turned the feature off. */
export function requireFeature(db: DbLike, workspaceId: string, feature: SharingFeature, off: () => HttpError): void {
  if (!featureAllowed(db, workspaceId, feature)) throw off();
}

const NO_STORE = "private, no-store";

/**
 * Registers, for a Fastify plugin, the rule above: a response to a request marked with the returned function leaves
 * with `cache-control: private, no-store`, whatever the handler set (a downloaded file says "private, max-age=3600").
 */
export function noStoreWhileManaged(app: FastifyInstance) {
  const marked = new WeakSet<FastifyRequest>();
  app.addHook("onSend", async (req, reply, payload) => {
    if (marked.has(req)) reply.header("cache-control", NO_STORE);
    return payload;
  });
  return (req: FastifyRequest) => void marked.add(req);
}

/**
 * Who is a guest and where a guest is refused: a guest only ever reaches the pages shared with them (they are never in
 * a space or a group). Apply the administrator's switch and the policy of the target space's owner.
 * Build one barrier for a batch of readers, with one verdict per space.
 */
export function guestBarrier(db: DbLike, userIds: Iterable<string>) {
  const ids = [...new Set(userIds)];
  const guests = new Set(
    ids.length
      ? db.all<{ id: string }>(sql`SELECT id FROM users WHERE role = 'guest' AND id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`).map((r) => r.id)
      : [],
  );
  const instanceOff = guests.size > 0 && !getInstanceSettings(db).allowGuests;
  const verdicts = new Map<string, boolean>();
  return {
    /** Whether this person is a guest (and has to be checked at all). */
    isGuest: (userId: string) => guests.has(userId),
    /** Whether this person, if a guest, is refused in the space (never for anyone who is not a guest). */
    refused(userId: string, workspaceId: string): boolean {
      if (!guests.has(userId)) return false;
      if (instanceOff) return true;
      let verdict = verdicts.get(workspaceId);
      if (verdict === undefined) verdicts.set(workspaceId, (verdict = !featureAllowed(db, workspaceId, "guests")));
      return verdict;
    },
  };
}
