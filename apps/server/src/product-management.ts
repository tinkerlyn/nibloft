import { adoptDraftInput } from "@nibloft/shared/tracker-adopt";
import { continueSetupInput, startSetupInput } from "@nibloft/shared/tracker-setup";
import { createTrackerInput, PRODUCT_MANAGEMENT, setTrackerColumnInput, updateTrackerInput, type TrackerDatabases } from "@nibloft/shared/trackers";
import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { adoptable, compare } from "./adopt-comparison.js";
import { audit } from "./audit.js";
import { requestChange } from "./change-context.js";
import type { DbLike } from "./db/index.js";
import { trackers, workspaces } from "./db/schema.js";
import { gitHubNotices, gitHubOf, gitHubRoutes } from "./github.js";
import { notFound, parseBody } from "./http.js";
import { recordChanges } from "./row-changes.js";
import type { FeatureUse, SpaceFeature, Thing } from "./space-features.js";
import { partProgress } from "./tracker-progress.js";
import { accessOfSetup, continueSetup, forgetSetup, setupsIn, spaceOfSetup, startSetup } from "./tracker-setup.js";
import {
  createTracker,
  removeTracker,
  resolveTracker,
  setTrackerColumn,
  setTrackerDatabases,
  trackerDatabaseInfo,
  trackerInfo,
  trackersIn,
} from "./trackers.js";

/**
 * The feature "Product management" of a space: its trackers (trackers.ts), their settings, and setting them up (tracker-setup.ts); and GitHub
 * repositories (github.ts).
 */

const tracker: Thing = (db, id) => db.select({ workspaceId: trackers.workspaceId }).from(trackers).where(eq(trackers.id, id)).get()?.workspaceId;

/** A write of a space's owner: in one transaction, where the question is asked again. Answers with the trackers as they are then. */
function change(use: FeatureUse, req: FastifyRequest, what: string | null, write: (tx: DbLike) => void) {
  const { db, spaceFeatures } = req.server;
  return db.transaction(
    (tx) => {
      spaceFeatures.requireSpace(tx, use.userId, PRODUCT_MANAGEMENT, use.workspaceId, "full");
      write(tx);
      if (what) {
        const space = tx.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, use.workspaceId)).get()!;
        const target = { type: "workspace" as const, id: use.workspaceId, label: space.name };
        audit(tx, req, { action: "workspace.feature_set", target, details: { feature: PRODUCT_MANAGEMENT, tracker: what } }, { atomic: true });
      }
      return list(tx, use);
    },
    { behavior: "immediate" },
  );
}

const list = (db: DbLike, { userId, workspaceId }: FeatureUse) => ({
  trackers: trackersIn(db, workspaceId).flatMap((found) => trackerInfo(db, userId, found) ?? []),
});

/** The tracker of the address, for somebody who has a role on its databases. */
function theirs(db: DbLike, { userId }: FeatureUse, req: FastifyRequest) {
  const found = resolveTracker(db, (req.params as { trackerId: string }).trackerId);
  if (!found || !trackerInfo(db, userId, found)) throw notFound();
  return found;
}

/** The databases that a body names: each in this space, with the right to change its columns. */
function askFor(use: FeatureUse, databases: TrackerDatabases, tx: DbLike) {
  for (const id of Object.values(databases)) if (id) use.page(id, "editor", tx);
  return databases;
}

const by = (use: FeatureUse, req: FastifyRequest) => ({ app: req.server, use, req });
const setupOf = (req: FastifyRequest) => (req.params as { setupId: string }).setupId;

export const productManagement: SpaceFeature = {
  id: PRODUCT_MANAGEMENT,
  routes: [
    {
      method: "GET",
      path: "/spaces/:spaceId/trackers",
      things: { spaceId: "space" },
      role: "viewer",
      handler: (use, req) => list(req.server.db, use),
    },
    {
      method: "POST",
      path: "/spaces/:spaceId/trackers",
      things: { spaceId: "space" },
      role: "full",
      handler: (use, req) => {
        const input = parseBody(createTrackerInput, req.body);
        return change(use, req, "added", (tx) => void createTracker(tx, use.workspaceId, askFor(use, input, tx)));
      },
    },
    {
      method: "PATCH",
      path: "/trackers/:trackerId",
      things: { trackerId: tracker },
      role: "full",
      handler: (use, req) => {
        const input = parseBody(updateTrackerInput, req.body);
        return change(use, req, "changed", (tx) => setTrackerDatabases(tx, theirs(tx, use, req).id, askFor(use, input, tx)));
      },
    },
    {
      method: "DELETE",
      path: "/trackers/:trackerId",
      things: { trackerId: tracker },
      role: "full",
      handler: (use, req) => change(use, req, "removed", (tx) => removeTracker(tx, theirs(tx, use, req).id)),
    },
    {
      // Which column is the sprint, the estimate…
      method: "PUT",
      path: "/trackers/:trackerId/columns",
      things: { trackerId: tracker },
      role: "full",
      handler: (use, req) => {
        const input = parseBody(setTrackerColumnInput, req.body);
        // "One entry only" can change rows, which their history shows.
        return change(use, req, null, (tx) => recordChanges(tx, requestChange(req), () => setTrackerColumn(tx, use.userId, theirs(tx, use, req), input)));
      },
    },
    {
      // For the settings of its columns: what the database is for, and which column has which meaning.
      method: "GET",
      path: "/databases/:databaseId",
      things: { databaseId: "page" },
      role: "viewer",
      handler: (use, req) => ({ tracker: trackerDatabaseInfo(req.server.db, use.userId, (req.params as { databaseId: string }).databaseId) }),
    },
    {
      // Those with something left to do. Only owners hear of them.
      method: "GET",
      path: "/spaces/:spaceId/setups",
      things: { spaceId: "space" },
      role: "full",
      handler: (use, req) => ({ setups: setupsIn(req.server, use.workspaceId) }),
    },
    {
      method: "POST",
      path: "/spaces/:spaceId/setups",
      things: { spaceId: "space" },
      role: "full",
      handler: async (use, req) => ({ setup: await startSetup(by(use, req), parseBody(startSetupInput, req.body)) }),
    },
    {
      // Goes on where it stopped, whoever started it.
      method: "POST",
      path: "/setups/:setupId/continue",
      things: { setupId: spaceOfSetup },
      role: "full",
      handler: async (use, req) => ({ setup: await continueSetup(by(use, req), setupOf(req), parseBody(continueSetupInput, req.body ?? {}).seen) }),
    },
    {
      // Who would get access to items, to look at before the setup's last step is turned on.
      method: "GET",
      path: "/setups/:setupId/access",
      things: { setupId: spaceOfSetup },
      role: "full",
      handler: (use, req) => ({ access: accessOfSetup(by(use, req), setupOf(req)) ?? null }),
    },
    {
      // The databases that a tracker could be made of.
      method: "GET",
      path: "/spaces/:spaceId/adoptable",
      things: { spaceId: "space" },
      role: "full",
      handler: (use, req) => adoptable(req.server.db, use),
    },
    {
      // What that would do, with what is chosen so far. It changes nothing.
      method: "POST",
      path: "/spaces/:spaceId/comparison",
      things: { spaceId: "space" },
      role: "full",
      handler: (use, req) => ({ comparison: compare(req.server.db, use, parseBody(adoptDraftInput, req.body)) }),
    },
    {
      method: "DELETE",
      path: "/setups/:setupId",
      things: { setupId: spaceOfSetup },
      role: "full",
      handler: (use, req) => {
        forgetSetup(by(use, req), setupOf(req));
        return { ok: true };
      },
    },
    {
      // How much is done of a project, a sprint or a release, of what the reader may read.
      method: "GET",
      path: "/progress/:pageId",
      things: { pageId: "page" },
      role: "viewer",
      handler: (use, req) => ({ progress: partProgress(req.server.db, use.userId, (req.params as { pageId: string }).pageId) }),
    },
    ...gitHubRoutes,
  ],
  jobs: (app) => [gitHubOf(app).job],
  timers: (app) => [gitHubOf(app).timer],
  notices: gitHubNotices,
  linkProviders: (app) => [gitHubOf(app).provider],
};
