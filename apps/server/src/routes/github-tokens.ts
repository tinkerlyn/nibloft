import type { FastifyPluginAsync } from "fastify";
import { gitHubOf } from "../github.js";
import { requireUser } from "../http.js";

/**
 * The GitHub tokens that somebody entered in their spaces. They can take each back at any time: also when they don't own the space any more,
 * and while the feature is off there. So these aren't routes of the feature.
 */
export const gitHubTokenRoutes: FastifyPluginAsync = async (app) => {
  const github = gitHubOf(app);

  app.get("/", async (req) => ({ tokens: github.tokensOf(requireUser(req).id) }));

  app.delete<{ Params: { connectionId: string } }>("/:connectionId", async (req) => {
    const { id } = requireUser(req);
    github.deleteToken(id, req, req.params.connectionId);
    return { tokens: github.tokensOf(id) };
  });
};
