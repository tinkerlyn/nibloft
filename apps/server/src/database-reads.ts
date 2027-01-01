import type { FastifyRequest } from "fastify";
import { atLeast, currentLocale, type DatabaseData, type DatabaseProperty, type DatabaseRow, type PageRole, type WebLink } from "@nibloft/shared";
import { isLinkColumn, linkedIds, type RowLinks } from "@nibloft/shared/link-kinds";
import { currentTokenScope, withoutTokenScope, withTokenScope } from "./api-tokens.js";
import { canReadAs, linkedRows, type CanRead } from "./databases.js";
import type { Db } from "./db/index.js";
import type { Asked, Turns, Withheld } from "./formula-turns.js";
import { requireUser } from "./http.js";
import { recheckMobileAccess } from "./mobile/access.js";
import { readRow } from "./narrowing.js";
import { recheckRequest } from "./request-credentials.js";
import { accessColumnOf, projectsToMakeIn } from "./permissions.js";
import { cellLimits, mayEditLinks } from "./row-rights.js";
import { requireRow } from "./row-creation.js";
import { webLinksOf } from "./web-links.js";

interface Options {
  /** For which reasons the answer may have a message in place of its formulas (by default none: the read is refused). */
  without?: readonly Withheld[];
}

/** What a table shows even when its formulas can't be computed, so that they can be changed. */
export const TABLE_WITHOUT = ["text", "long"] as const;

/**
 * Every read that computes the formulas of a database goes through here: it takes turns with the others, and may be run
 * several times (formula-turns.ts). Each time, the caller is checked anew, then `access`, then `read` gets what `access`
 * returned. Both are needed, so that no route can read with rights from before a pause.
 */
export function createDatabaseReads(db: Db, turns: Turns) {
  const gone = (req: FastifyRequest) => () => req.raw.socket?.destroyed === true;
  return {
    /**
     * For someone with an account: in the browser, with a token, on a device, or the server itself in their name. Their
     * session, token or device must still be valid, and their account active. `access` checks the page.
     */
    member<A, T>(req: FastifyRequest, access: (userId: string) => A, read: (access: A, userId: string) => T, options: Options & Pick<Asked<A, T>, "always"> = {}): Promise<T> {
      const check = <R>(then: (userId: string) => R): R => {
        if (!req.mobilePrincipal) return recheckRequest(db, req, then);
        recheckMobileAccess(db, req);
        return then(req.mobilePrincipal.user.id);
      };
      return turns.ask({
        ...options,
        owner: `person ${requireUser(req).id}`,
        gone: gone(req),
        // A token may have been given fewer spaces since: what is read follows its scope of now too.
        access: () => check((userId) => ({ userId, allowed: access(userId), scope: currentTokenScope() ?? null })),
        read: ({ userId, allowed, scope }) => withoutTokenScope(() => withTokenScope(scope, () => read(allowed, userId))),
      });
    },

    /**
     * For whoever opens a public link. `access` checks that the link is open to them. `same` names the answer among
     * those of the link: all who ask for it meanwhile get the same one, so it must not depend on the request.
     */
    visitor<A, T>(req: FastifyRequest, token: string, same: string, access: () => A, read: (access: A) => T, options: Pick<Asked<A, T>, "always"> = {}): Promise<T> {
      return turns.ask({ ...options, owner: `link ${token}`, gone: gone(req), same: JSON.stringify([currentLocale(), same]), access, read, without: ["text"] });
    },
  };
}

export type DatabaseReads = ReturnType<typeof createDatabaseReads>;

/** A row as it is after a change to it, for whoever made the change. Changing it once more (`replayed`) only says that it is done. */
export function savedRow(req: FastifyRequest, databaseId: string, rowId: string, replayed = req.creationReplay) {
  const { db, reads } = req.server;
  return reads.member(
    req,
    // Even if the row is in the trash by then.
    (userId) => requireRow(db, userId, databaseId, rowId, "viewer", { includeTrashed: replayed }),
    ({ role }, userId) => {
      const canRead = canReadAs(db, userId);
      const { row, related, people, properties } = readRow(db, userId, databaseId, rowId, role, canRead);
      return { row, related, people, ...rowLinks(req, userId, databaseId, { row, properties }, canRead), ...rowRights(req, userId, databaseId, properties, role) };
    },
    { without: TABLE_WITHOUT, always: true },
  );
}

/**
 * `links` beside a row, for its page in the browser: what stands in its link columns (`RowLinks`), so that the page needs
 * neither the whole database nor a request for each link. Nothing where no kind of link is switched on, and nothing for a
 * device, which has the rows in its copy. `properties` and `row` as this person gets them.
 */
export function rowLinks(
  req: FastifyRequest,
  userId: string,
  databaseId: string,
  { row, properties }: { row: Pick<DatabaseRow, "id" | "values">; properties: DatabaseProperty[] },
  canRead: CanRead,
): { links?: RowLinks } {
  if (req.mobilePrincipal || !properties.some(isLinkColumn)) return {};
  const { db } = req.server;
  return {
    links: {
      rows: linkedRows(db, databaseId, canRead, linkedIds(properties, row.values)),
      // A link is written on both rows. Who may edit this one is offered the others they may edit (`findRows`).
      editable: mayEditLinks(db, userId, databaseId, row.id),
    },
  };
}

/** `webLinks` beside a row that has some, for whoever may read the row. Not for a device: the page asks for them there. */
export function rowWebLinks(req: FastifyRequest, rowId: string): { webLinks?: WebLink[] } {
  const webLinks = req.mobilePrincipal ? [] : webLinksOf(req.server.db, req.server.linkProviders, rowId);
  return webLinks.length ? { webLinks } : {};
}

/**
 * Beside a row, for its editor who is none of the whole database, in the browser: the projects in which they may make rows, and what
 * they can't do with its cells. The page offers nothing that would be refused.
 */
export function rowRights(
  req: FastifyRequest,
  userId: string,
  databaseId: string,
  properties: DatabaseProperty[],
  role: PageRole,
): Pick<DatabaseData, "createIn" | "accessPropertyId" | "limits"> {
  if (req.mobilePrincipal || !atLeast(role, "editor")) return {};
  const { db } = req.server;
  const limits = cellLimits(db, userId, databaseId, properties);
  const scope = limits.limits?.readers && accessColumnOf(db, databaseId);
  if (!scope) return limits;
  const createIn = projectsToMakeIn(db, userId, databaseId);
  return { ...limits, ...(createIn.size && { createIn: [...createIn], accessPropertyId: scope }) };
}
