import type { FastifyPluginAsync } from "fastify";
import { atLeast, t } from "@nibloft/shared";
import type { KeyMatch } from "@nibloft/shared/row-keys";
import { eq } from "drizzle-orm";
import { pages } from "../db/schema.js";
import { notFound, requireUser } from "../http.js";
import { contentBudget } from "../mobile/parity/content-admin/requests.js";
import { findByKey } from "../key-lookup.js";
import { databaseAccess, getPageChains, pageRolesFromChains } from "../permissions.js";

export const itemRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  // The items with a key, among those the person may read (key-lookup.ts). Several when two databases use the same key.
  app.get<{ Params: { key: string } }>("/by-key/:key", async (req, reply): Promise<{ matches: KeyMatch[] }> => {
    const user = requireUser(req);
    contentBudget(req, reply);
    const found = findByKey(db, user.id, req.params.key);
    // No key, a key of nothing and a key of an item they can't read: one answer.
    if (!found.length) throw notFound();
    const chains = getPageChains(
      db,
      found.map(({ id }) => id),
    );
    const all = new Map(chains);
    for (const chain of chains.values()) {
      for (const [index, page] of chain.entries()) if (!all.has(page.id)) all.set(page.id, chain.slice(index));
    }
    const roleOf = pageRolesFromChains(db, [user.id], all);
    const matches = found.map(({ id, databaseId, key, shown, current }): KeyMatch => {
      const item = db.select({ title: pages.title, icon: pages.icon, workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, id)).get()!;
      const access = databaseAccess(db, user.id, databaseId);
      return {
        id,
        databaseId,
        // One row shared on its own doesn't name its database.
        databaseTitle: access && (access.kind === "whole" || access.opens) ? access.page.title : null,
        workspaceId: item.workspaceId,
        title: item.title,
        icon: item.icon,
        path: chains
          .get(id)!
          .slice(1)
          .filter((page) => atLeast(roleOf(user.id, page.id), "viewer"))
          .map((page) => page.title || t("common.untitled"))
          .reverse(),
        key,
        shown,
        current,
      };
    });
    matches.sort((a, b) => Number(b.current) - Number(a.current) || (a.databaseTitle ?? "").localeCompare(b.databaseTitle ?? ""));
    return { matches };
  });
};
