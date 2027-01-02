import type { MobileFeatureSpace } from "@nibloft/shared";
import { PRODUCT_MANAGEMENT } from "@nibloft/shared/trackers";
import { and, eq, ne } from "drizzle-orm";
import type { DbLike } from "../../db/index.js";
import { effectiveWorkspaceMembers, workspaces } from "../../db/schema.js";
import type { SpaceFeatures } from "../../space-features.js";
import { trackerLists } from "../../trackers.js";

/**
 * The spaces of a person in which features are on, for their device: what the list of spaces tells them in the browser, and the
 * trackers that "Product management" has there. Off, not allowed and not there are one and the same, and people who aren't
 * members of a space (somebody with a single page of it) aren't told that it has any.
 */
export function deviceFeatureSpaces(db: DbLike, spaceFeatures: SpaceFeatures, userId: string): MobileFeatureSpace[] {
  const member = and(eq(effectiveWorkspaceMembers.userId, userId), ne(workspaces.kind, "account"));
  const spaces = db
    .selectDistinct({ id: workspaces.id })
    .from(effectiveWorkspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, effectiveWorkspaceMembers.workspaceId))
    .where(member)
    .orderBy(workspaces.id)
    .all();
  const ids = spaces.map(({ id }) => id);
  const on = spaceFeatures.onIn(db, ids);
  return ids.flatMap((id) => {
    const features = on.get(id);
    if (!features) return [];
    const named = features.map((feature) => ({ id: feature, name: spaceFeatures.nameOf(feature) }));
    return [{ id, features: named, ...(features.includes(PRODUCT_MANAGEMENT) && { trackers: trackerLists(db, id) }) }];
  });
}
