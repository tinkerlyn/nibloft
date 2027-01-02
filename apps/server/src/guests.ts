import { t } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { invitations, pagePermissions, users } from "./db/schema.js";
import { HttpError } from "./http.js";
import { getChain, isTrashed, roleFromChain } from "./permissions.js";
import { mayGive } from "./share-limits.js";
import { featureAllowed } from "./sharing-policy.js";
import { getInstanceSettings } from "./settings.js";
import type { UserRow } from "./users.js";

/**
 * Guests: people from outside invited on a page. They have an account like anyone, but no space of their own, and
 * only reach the pages shared with them (permissions.ts already decides page by page). What they may not do besides
 * is listed here, refused on the server for every request.
 */

export const isGuest = (user: Pick<UserRow, "role"> | null | undefined) => user?.role === "guest";

/** Administrators can turn guests off: no new ones, and those who exist can't sign in until it is on again. */
export const guestsAllowed = (db: DbLike) => getInstanceSettings(db).allowGuests;

/**
 * What a guest may not do, by method and route: create a space, have a home page (it lives in a space of
 * one's own), make API tokens or connect apps, look people up or list groups, share a page or publish it, invite other
 * guests, import files. The routes are those the request matched, as registered ("/api/pages/:id/shares"), never the
 * address as sent: the router decodes "%77orkspaces" to "workspaces", so a test on the raw address could be dodged.
 */
const GUEST_DENIED: { methods: string[] | "*"; path: RegExp }[] = [
  { methods: ["POST"], path: /^\/api\/workspaces\/?$/ },
  { methods: "*", path: /^\/api\/(home|(inbox|capture)(\/target)?|demo)\/?$/ },
  { methods: "*", path: /^\/api\/tokens(\/|$)/ },
  { methods: ["POST"], path: /^\/api\/oauth\/authorize\/?$/ },
  { methods: "*", path: /^\/api\/users\/lookup\/?$/ },
  { methods: "*", path: /^\/api\/workspaces\/[^/]+\/member-lookup\/?$/ },
  { methods: "*", path: /^\/api\/groups(\/|$)/ },
  { methods: ["PUT", "DELETE"], path: /^\/api\/pages\/[^/]+\/(shares|group-shares|public-link)(\/|$)/ },
  // A button's public form runs as its author for anyone with the link: publishing one is publishing.
  { methods: ["PUT", "DELETE"], path: /^\/api\/buttons\/public-link\/?$/ },
  { methods: "*", path: /^\/api\/pages\/[^/]+\/guests(\/|$)/ },
  { methods: "*", path: /^\/api\/import\// },
];

/** Whether a guest is refused this request, by the route it matched (none: it ends in a 404 anyway). */
export function guestRefused(method: string, route: string | null): boolean {
  if (!route) return false;
  return GUEST_DENIED.some((d) => (d.methods === "*" || d.methods.includes(method)) && d.path.test(route));
}

/**
 * Whether guests may be invited, and used, in the space: the administrator's switch for the whole instance, and what
 * the policy of the space's owner says (sharing-policy.ts).
 */
export const guestsAllowedIn = (db: DbLike, workspaceId: string) => guestsAllowed(db) && featureAllowed(db, workspaceId, "guests");

export const guestForbidden = () => new HttpError(403, "guest_forbidden", t("error.guestForbidden"));
export const guestsOff = () => new HttpError(403, "guests_off", t("error.guestsOff"));

type Invitation = typeof invitations.$inferSelect;

export function guestInvitationStatus(db: DbLike, inv: Invitation): "usable" | "inviter_lost_access" | "unavailable" {
  if (inv.role !== "guest") return "usable";
  if (!inv.pageId) return "unavailable";
  const chain = getChain(db, inv.pageId);
  if (!chain.length) return "unavailable";
  const inviter = db.select({ role: users.role, disabled: users.disabled }).from(users).where(eq(users.id, inv.createdBy)).get();
  if (!inviter || inviter.disabled || isGuest(inviter) || roleFromChain(db, inv.createdBy, chain) !== "full") return "inviter_lost_access";
  // A project takes its items along: whoever invited somebody to it has to have as much on them, now.
  if (!mayGive(db, inv.createdBy, chain[0]!, inv.pageRole ?? "viewer")) return "inviter_lost_access";
  return guestsAllowedIn(db, chain[0]!.workspaceId) && !isTrashed(chain) ? "usable" : "unavailable";
}

/** Once the guest's account exists: the page they were invited on is shared with them. */
export function grantInvitedPage(db: DbLike, inv: Invitation, userId: string) {
  if (inv.role !== "guest" || !inv.pageId) return;
  const role = inv.pageRole ?? "viewer";
  db.insert(pagePermissions)
    .values({ pageId: inv.pageId, userId, role, grantedBy: inv.createdBy })
    .onConflictDoUpdate({ target: [pagePermissions.pageId, pagePermissions.userId], set: { role } })
    .run();
}
