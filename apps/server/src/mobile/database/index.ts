import {
  MOBILE_DATABASE_MAX_LIMIT,
  mobileCommandIdSchema,
  mobileDatabaseCursorSchema,
  mobileDatabaseGroupsQuery,
  mobileDatabaseMembershipQuery,
  mobileDatabasePeopleQuery,
  mobileDatabaseRowsQuery,
  mobileDatabaseSectionQuery,
  t,
  type MobileDatabaseSection,
  viewOwnerSchema,
} from "@nibloft/shared";
import { z } from "zod";
import { canReadAs, findRows, listProperties, readableGroups } from "../../databases.js";
import { HttpError, isNotModified, notFound, parseBody } from "../../http.js";
import { recheckMobileAccess } from "../access.js";
import { catalogPublicationError } from "../changes/publication.js";
import type { MobileArea } from "../index.js";
import { turnNow } from "../../formula-turns.js";
import { opensPart, shownInSection } from "../../presentations.js";
import { openedDatabase, readPart, sectionView } from "../../database-part.js";
import { relationGroups } from "../../relation-groups.js";
import { databaseMembership } from "./membership.js";
import { databasePeople } from "./people.js";
import { selectionAccess } from "./projection.js";
import { createDatabaseStore } from "./store.js";

const id = z.string().min(1).max(100);
const query = z
  .strictObject({
    databaseId: id,
    rowId: id.optional(),
    pageId: viewOwnerSchema.shape.pageId.optional(),
    blockId: viewOwnerSchema.shape.blockId.optional(),
    generation: mobileDatabaseCursorSchema.shape.generation.optional(),
    position: mobileDatabaseCursorSchema.shape.position.optional(),
    pendingCommands: z
      .string()
      .max(591)
      .transform((ids) => ids.split(","))
      .pipe(z.array(mobileCommandIdSchema).max(16))
      .optional(),
    /** Asks for the proofs of the columns also when nothing changed: the device has none, or not all. */
    propertyRevisions: z.literal("1").optional(),
    limit: z
      .string()
      .regex(/^[1-9]\d{0,2}$/)
      .transform(Number)
      .pipe(z.int().max(MOBILE_DATABASE_MAX_LIMIT))
      .default(MOBILE_DATABASE_MAX_LIMIT),
  })
  .refine(({ rowId, pageId, blockId, generation, position }) => !!pageId === !!blockId && !(rowId && pageId) && !!generation === !!position);

export const mobileArea: MobileArea = {
  describe: () => ({ operations: { database: { projection: true, deltas: true, people: true, membership: true, rowSearch: true, itemKeys: true, groups: true, structure: true, activity: true, sections: true } } }),
  routes: async (app) => {
    const store = createDatabaseStore(app.db, app.config.appSecret);
    const cleanup = setInterval(() => {
      try {
        store.expire();
      } catch (error) {
        app.log.warn({ err: error }, "Could not expire mobile database checkpoints");
      }
    }, 60_000).unref();
    app.addHook("onClose", async () => clearInterval(cleanup));

    const budget = app.rateLimit({
      max: 120,
      timeWindow: "1 minute",
      keyGenerator: (req) => req.mobilePrincipal!.sessionId,
      errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
    });
    app.get(
      "/v1/database/people",
      {
        exposeHeadRoute: false,
        // The browser's person picker reads GET /api/users; a guest may read it too.
        config: {
          mobileScopes: [
            { credentials: "device", methods: ["GET"], kind: "account", target: "self", minimum: "viewer", guests: { method: "GET", route: "/api/users" } },
          ],
        },
      },
      async (req, reply) => {
        const selection = parseBody(mobileDatabasePeopleQuery, req.query);
        const directory = app.db.transaction((tx) => {
          recheckMobileAccess(tx, req);
          return databasePeople(tx, req.mobilePrincipal!, selection, app.config.appSecret);
        });
        reply.header("cache-control", "private, no-cache").header("vary", "authorization");
        return isNotModified(reply, `"${directory.revision}"`) ? reply.send() : directory;
      },
    );

    // Rows to choose from for a filter, some at a time: the browser's GET /api/databases/:id/rows/search, judged the same way.
    // Typing asks often: it has a limit of its own, so that it never holds up the copies.
    const typing = app.rateLimit({
      max: 120,
      timeWindow: "1 minute",
      keyGenerator: (req) => "rows:" + req.mobilePrincipal!.sessionId,
      errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
    });
    app.get(
      "/v1/database/rows",
      {
        exposeHeadRoute: false,
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: ["GET"],
              kind: "account",
              target: "self",
              minimum: "viewer",
              guests: { method: "GET", route: "/api/databases/:id/rows/search" },
            },
          ],
        },
      },
      async (req, reply) => {
        const { databaseId, q } = parseBody(mobileDatabaseRowsQuery, req.query);
        await typing.call(app, req, reply);
        const found = app.db.transaction((tx) => {
          recheckMobileAccess(tx, req);
          return findRows(tx, req.mobilePrincipal!.user.id, databaseId, q);
        });
        if (!found) throw notFound();
        reply.header("cache-control", "private, no-store").header("vary", "authorization");
        return found;
      },
    );

    // The rows a view is grouped by, those without a card too: the browser's GET /api/databases/:id/groups, judged the same way.
    // They have a limit of their own, so that boards never hold up the copies.
    const grouping = app.rateLimit({
      max: 120,
      timeWindow: "1 minute",
      keyGenerator: (req) => "groups:" + req.mobilePrincipal!.sessionId,
      errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
    });
    app.get(
      "/v1/database/groups",
      {
        exposeHeadRoute: false,
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: ["GET"],
              kind: "account",
              target: "self",
              minimum: "viewer",
              guests: { method: "GET", route: "/api/databases/:id/groups" },
            },
          ],
        },
      },
      async (req, reply) => {
        const { databaseId, page, section, ...input } = parseBody(mobileDatabaseGroupsQuery, req.query);
        await grouping.call(app, req, reply);
        const groups = await app.reads.member(
          req,
          (userId) => openedDatabase(app.db, userId, databaseId),
          (access, userId) =>
            app.db.transaction((tx) => {
              recheckMobileAccess(tx, req);
              const shown = page && section ? shownInSection(tx, userId, databaseId, { page, section }, opensPart(tx, userId)) : undefined;
              const part = access.kind === "part" ? readPart(tx, userId, access) : undefined;
              return relationGroups(tx, userId, databaseId, access, input, shown, part);
            }),
          { without: ["text"] },
        );
        reply.header("cache-control", "private, no-store").header("vary", "authorization");
        return groups;
      },
    );

    // The view that a section on the page of a row shows: the browser's GET /api/databases/:id?page=…&section=…, judged the same way,
    // without the rows, which the device has. It has a limit of its own, so that such a page never holds up the copies.
    const showing = app.rateLimit({
      max: 120,
      timeWindow: "1 minute",
      keyGenerator: (req) => "section:" + req.mobilePrincipal!.sessionId,
      errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
    });
    app.get(
      "/v1/database/section",
      {
        exposeHeadRoute: false,
        config: {
          mobileScopes: [
            { credentials: "device", methods: ["GET"], kind: "account", target: "self", minimum: "viewer", guests: { method: "GET", route: "/api/databases/:id" } },
          ],
        },
      },
      async (req, reply) => {
        const { databaseId, ...place } = parseBody(mobileDatabaseSectionQuery, req.query);
        await showing.call(app, req, reply);
        const answer = await app.reads.member(
          req,
          (userId) => {
            const opened = openedDatabase(app.db, userId, databaseId);
            return { opened, shown: shownInSection(app.db, userId, databaseId, place, opensPart(app.db, userId)) };
          },
          ({ opened, shown }, userId): MobileDatabaseSection => {
            recheckMobileAccess(app.db, req);
            if (opened.kind === "part") return { view: sectionView(readPart(app.db, userId, opened), place, shown) };
            const { view } = shown;
            const views = view ? readableGroups(app.db, databaseId, listProperties(app.db, databaseId), [view], canReadAs(app.db, userId)) : [];
            return { view: views[0] ?? null };
          },
          { without: ["text"] },
        );
        reply.header("cache-control", "private, no-store").header("vary", "authorization");
        return answer;
      },
    );

    // Saved-view membership (archive issue 246): rows and order of the saved views a device cannot evaluate itself.
    app.get(
      "/v1/database/membership",
      {
        exposeHeadRoute: false,
        // The same read as the projection: the browser's GET /api/databases/:id, which a guest may call too.
        config: {
          mobileScopes: [
            { credentials: "device", methods: ["GET"], kind: "account", target: "self", minimum: "viewer", guests: { method: "GET", route: "/api/databases/:id" } },
          ],
        },
      },
      async (req, reply) => {
        if (req.url.length > 1024 + 8 * 101) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
        const { databaseId, pageId, blockId, views } = parseBody(mobileDatabaseMembershipQuery, req.query);
        await budget.call(app, req, reply);
        const owner = pageId && blockId ? { pageId, blockId } : undefined;
        const selection = { databaseId, owner };
        const { membership, tag } = await app.reads.member(
          req,
          (userId) => selectionAccess(app.db, userId, selection),
          () =>
            app.db.transaction((tx) => {
              recheckMobileAccess(tx, req);
              return databaseMembership(tx, req.mobilePrincipal!, selection, views, app.config.appSecret, turnNow());
            }),
          { without: ["text"] },
        );
        // Unlike elsewhere, "*" gets the whole answer: only a tag made for this account says what the device has.
        const condition = req.headers["if-none-match"];
        reply.header("cache-control", "private, no-cache").header("vary", "authorization").header("etag", tag);
        if (condition?.match(/(?:W\/)?"[^"]*"/g)?.some((candidate) => candidate === tag || candidate === `W/${tag}`)) return reply.code(304).send();
        return membership;
      },
    );

    for (const mode of ["projection", "changes"] as const) {
      app.get(
        `/v1/database/${mode}`,
        {
          exposeHeadRoute: false,
          config: {
            mobileScopes: [
              {
                credentials: "device",
                methods: ["GET"],
                kind: "account",
                target: "self",
                minimum: "viewer",
                guests: { method: "GET", route: "/api/databases/:id" },
              },
            ],
          },
        },
        async (req, reply) => {
          if (req.url.length > 1024 + (Object.hasOwn(req.query as object, "pendingCommands") ? 640 : 0))
            throw new HttpError(400, "invalid_input", t("error.invalidInput"));
          const { databaseId, rowId, pageId, blockId, generation, position, limit, pendingCommands, propertyRevisions } = parseBody(query, req.query);
          if (mode === "changes" && !position) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
          await budget.call(app, req, reply);
          try {
            return await app.reads.member(
              req,
              // The store asks for access, in its transaction: it also says what became of a cursor.
              () => undefined,
              () =>
                store.read(
                  (tx) => {
                    recheckMobileAccess(tx, req);
                    return req.mobilePrincipal!;
                  },
                  { databaseId, rowId, ...(pageId && blockId ? { owner: { pageId, blockId } } : {}) },
                  mode,
                  limit,
                  generation && position ? { stream: "database", generation, position } : undefined,
                  { pendingCommands, provesProperties: !!propertyRevisions },
                ),
              { without: ["text"] },
            );
          } catch (error) {
            if (error instanceof HttpError && error.statusCode === 429) reply.header("retry-after", error.data?.retryAfter ?? 60);
            return catalogPublicationError(reply, error);
          }
        },
      );
    }
  },
};
