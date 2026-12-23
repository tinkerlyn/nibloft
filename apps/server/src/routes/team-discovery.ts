import { and, asc, eq, isNull } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { requireTeamSession } from "../auth/team-session.js";
import { effectiveWorkspaceMembers, teamMembers, teams, workspaceOwnership, workspaces } from "../db/schema.js";
import type { MobileRouteScope } from "../mobile/access.js";

function teamDiscoveryRoutes(path: string, device: boolean): FastifyPluginAsync {
  return async (app) => {
    app.addHook("onSend", async (_req, reply, payload) => {
      reply.header("cache-control", "private, no-store");
      return payload;
    });
    const viewer = {
      credentials: "device",
      kind: "account",
      target: "self",
      guests: false,
      methods: ["GET"],
      minimum: "viewer",
    } as const satisfies MobileRouteScope;
    app.get(path, { exposeHeadRoute: false, config: device ? { mobileScopes: [viewer] } : {} }, async (req) =>
      app.db.transaction((db) => {
        const { id: userId } = requireTeamSession(db, req);
        const memberships = db
          .select({ id: teams.id, name: teams.name, role: teamMembers.role })
          .from(teamMembers)
          .innerJoin(teams, eq(teams.id, teamMembers.teamId))
          .where(and(eq(teamMembers.userId, userId), isNull(teamMembers.waitingId)))
          .orderBy(asc(teamMembers.createdAt), asc(teams.id))
          .all();
        const workspaceIds = new Map(memberships.map(({ id }) => [id, [] as string[]]));
        if (memberships.length) {
          const grants = db
            .selectDistinct({ id: workspaces.id, teamId: teamMembers.teamId })
            .from(effectiveWorkspaceMembers)
            .innerJoin(workspaceOwnership, eq(workspaceOwnership.workspaceId, effectiveWorkspaceMembers.workspaceId))
            .innerJoin(
              teamMembers,
              and(eq(teamMembers.userId, userId), eq(teamMembers.teamId, workspaceOwnership.teamId), isNull(teamMembers.waitingId)),
            )
            .innerJoin(workspaces, and(eq(workspaces.id, workspaceOwnership.workspaceId), eq(workspaces.kind, "shared")))
            .where(eq(effectiveWorkspaceMembers.userId, userId))
            .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
            .all();
          for (const { id, teamId } of grants) workspaceIds.get(teamId)!.push(id);
        }
        return { teams: memberships.map((team) => ({ ...team, workspaceIds: workspaceIds.get(team.id)! })) };
      }),
    );
  };
}

export const browserTeamDiscoveryRoutes = teamDiscoveryRoutes("/me/teams", false);
export const deviceTeamDiscoveryRoutes = teamDiscoveryRoutes("/v1/account/teams", true);
