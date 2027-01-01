import type { FastifyPluginAsync } from "fastify";
import { atLeast, LINK_LOOKUP_MAX, t, type KeyedItem } from "@nibloft/shared";
import { parseItemKey, type KeyMatch } from "@nibloft/shared/row-keys";
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { pages } from "../db/schema.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { contentBudget } from "../mobile/parity/content-admin/requests.js";
import { findByKey, itemsOfKeys } from "../key-lookup.js";
import { itemMarks } from "../item-links.js";
import { pageMeta, summaryFor } from "../pages.js";
import { databaseAccess, getPageChains, pageRolesFromChains } from "../permissions.js";

const keysQuery = z.object({
  keys: z
    .string()
    .transform((keys) => [...new Set(keys.split(",").filter((key) => parseItemKey(key)))])
    .pipe(z.array(z.string()).max(LINK_LOOKUP_MAX)),
});

export const itemRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  // Each key typed in a text is one request, a long list pasted one for each 50.
  const keysLimit = app.rateLimit({
    max: 120,
    timeWindow: "1 minute",
    // Only counts: the route itself refuses whoever isn't signed in.
    keyGenerator: (req) => req.user?.id ?? req.ip,
    errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
  });

  // The items that keys written in a text name, to make links of them: those that name one item for the person who asks.
  // Of any other key nothing is said, whether it is one of nothing, of several items or of one they can't read.
  app.get("/by-keys", { preHandler: keysLimit }, async (req): Promise<{ items: KeyedItem[] }> => {
    const user = requireUser(req);
    const { keys } = parseBody(keysQuery, req.query);
    const found = [...itemsOfKeys(db, user.id, keys)].map(([asked, id]) => ({ asked, id }));
    if (!found.length) return { items: [] };
    const ids = found.map(({ id }) => id);
    const summary = summaryFor(db, user.id);
    const summaries = new Map(
      db
        .select(pageMeta)
        .from(pages)
        .where(inArray(pages.id, ids))
        .all()
        .map((page) => [page.id, summary(page)]),
    );
    const marks = itemMarks(db, user.id, ids);
    return { items: found.map(({ asked, id }) => ({ asked, page: summaries.get(id)!, item: marks[id] ?? null })) };
  });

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
