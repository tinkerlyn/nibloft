import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { audit } from "../audit.js";
import { requireTeamSession } from "../auth/team-session.js";
import type { DbLike } from "../db/index.js";
import { notFound, parseBody } from "../http.js";
import { checkTeamRevision, teamIfMatch, teamRevisionTag } from "../machine/team-membership.js";
import type { MobileRouteScope } from "../mobile/access.js";
import {
  createTeamGroup,
  deleteTeamGroup,
  listTeamGroups,
  renameTeamGroup,
  setTeamGroupMember,
  teamDirectory,
  teamGroupNameInput,
  type TeamGroupResult,
} from "../team-groups.js";
import { activeTeamRole } from "../team-workspaces.js";

type TeamParams = { teamId: string };
type GroupParams = TeamParams & { groupId: string };
const directoryScope = {
  credentials: "device",
  kind: "team",
  param: "teamId",
  guests: false,
  methods: ["GET"],
  minimum: "viewer",
} as const satisfies MobileRouteScope;

function checkTeam(db: DbLike, req: FastifyRequest, teamId: string, manage = false) {
  const user = requireTeamSession(db, req);
  const role = activeTeamRole(db, teamId, user.id);
  if (!role || (manage && role !== "admin" && role !== "owner")) throw notFound();
}

function teamDirectoryRoutes(path: string, device: boolean): FastifyPluginAsync {
  return async (app) => {
    app.addHook("onSend", async (_req, reply, payload) => {
      reply.header("cache-control", "private, no-store");
      return payload;
    });
    app.get<{ Params: TeamParams }>(path, { exposeHeadRoute: false, config: device ? { mobileScopes: [directoryScope] } : {} }, async (req) =>
      app.db.transaction((db) => {
        checkTeam(db, req, req.params.teamId);
        return teamDirectory(db, req.params.teamId);
      }),
    );
  };
}

export const deviceTeamDirectoryRoutes = teamDirectoryRoutes("/v1/teams/:teamId/directory", true);

export const browserTeamGroupRoutes: FastifyPluginAsync = async (app) => {
  await app.register(teamDirectoryRoutes("/:teamId/directory", false));
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("cache-control", "private, no-store");
    return payload;
  });
  const path = "/:teamId/groups";
  app.get<{ Params: TeamParams }>(path, { exposeHeadRoute: false }, async (req, reply) =>
    app.db.transaction((db) => {
      const { teamId } = req.params;
      checkTeam(db, req, teamId, true);
      reply.header("etag", teamRevisionTag(db, teamId));
      return listTeamGroups(db, teamId);
    }),
  );

  function write(req: FastifyRequest<{ Params: TeamParams }>, reply: FastifyReply, change: (db: DbLike) => TeamGroupResult) {
    const { teamId } = req.params;
    const { result, etag } = app.db.transaction(
      (db) => {
        checkTeam(db, req, teamId, true);
        checkTeamRevision(db, teamId, teamIfMatch(req));
        const result = change(db);
        if (result.change) {
          audit(
            db,
            req,
            {
              action: result.change,
              target: { type: "group", id: result.groupId },
              details: { teamId, ...(result.memberId && { memberId: result.memberId }) },
            },
            { atomic: true },
          );
        }
        return { result, etag: teamRevisionTag(db, teamId) };
      },
      { behavior: "immediate" },
    );
    for (const userId of result.revoked ?? []) app.collab.revalidateUser(userId);
    return reply.header("etag", etag).code(result.status).send(result.body);
  }

  app.post<{ Params: TeamParams }>(path, async (req, reply) =>
    write(req, reply, (db) => createTeamGroup(db, req.params.teamId, parseBody(teamGroupNameInput, req.body).name)),
  );
  app.patch<{ Params: GroupParams }>(`${path}/:groupId`, async (req, reply) =>
    write(req, reply, (db) => renameTeamGroup(db, req.params.teamId, req.params.groupId, parseBody(teamGroupNameInput, req.body).name)),
  );
  app.delete<{ Params: GroupParams }>(`${path}/:groupId`, async (req, reply) =>
    write(req, reply, (db) => deleteTeamGroup(db, req.params.teamId, req.params.groupId)),
  );
  for (const method of ["PUT", "DELETE"] as const) {
    app.route<{ Params: GroupParams & { accountId: string } }>({
      method,
      url: `${path}/:groupId/members/:accountId`,
      handler: async (req, reply) =>
        write(req, reply, (db) => setTeamGroupMember(db, req.params.teamId, req.params.groupId, req.params.accountId, method === "PUT")),
    });
  }
};
