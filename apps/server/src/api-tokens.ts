import { AsyncLocalStorage } from "node:async_hooks";
import { accountSpaceOf } from "./own-space.js";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { API_TOKEN_PREFIX, atLeast, type AgentAction, type AgentActivity, type ApiToken, type CreateApiTokenInput } from "@nibloft/shared";
import type { Db, DbLike } from "./db/index.js";
import { agentActivity, apiTokens, users } from "./db/schema.js";
import { getPageChains, pageRolesFromChains } from "./permissions.js";
import { hashToken, newToken } from "./auth/tokens.js";

/** What a request made with a personal token may reach. */
export interface TokenScope {
  tokenId: string;
  /** The token's name, shown on what it changed. */
  name: string;
  workspaceIds: string[];
  readOnly: boolean;
}

// The scope of the token the current request was made with; nothing for the app's own requests.
const storage = new AsyncLocalStorage<TokenScope>();

/** Runs `fn` with the permission checks limited to a token's scope. */
export function withTokenScope<T>(scope: TokenScope | null, fn: () => T): T {
  return scope ? storage.run(scope, fn) : fn();
}

export const currentTokenScope = (): TokenScope | undefined => storage.getStore();

/** Runs `fn` without the scope of the request that led to it (work done for other people, e.g. telling them of a change). */
export const withoutTokenScope = <T>(fn: () => T): T => storage.exit(fn);

/** Whether the current request may reach this space: always, unless made with a token limited to other spaces. */
export function scopeAllows(workspaceId: string): boolean {
  const scope = storage.getStore();
  return !scope || scope.workspaceIds.includes(workspaceId);
}

const toApiToken = (r: typeof apiTokens.$inferSelect): ApiToken => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  workspaceIds: r.workspaceIds,
  readOnly: r.readOnly,
  app: r.clientId !== null,
  expiresAt: r.expiresAt?.toISOString() ?? null,
  lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
});

export function listApiTokens(db: Db, userId: string): ApiToken[] {
  return db.select().from(apiTokens).where(eq(apiTokens.userId, userId)).orderBy(desc(apiTokens.createdAt)).all().map(toApiToken);
}

/** Makes a token; the value returned is the only time it is seen. */
export function createApiToken(db: Db, userId: string, input: CreateApiTokenInput): { token: string; apiToken: ApiToken } {
  const token = API_TOKEN_PREFIX + newToken();
  const row = db
    .insert(apiTokens)
    .values({
      id: randomUUID(),
      userId,
      name: input.name,
      tokenHash: hashToken(token),
      prefix: token.slice(0, API_TOKEN_PREFIX.length + 6),
      workspaceIds: [...new Set(input.workspaceIds)],
      readOnly: input.readOnly,
      expiresAt: input.expiresInDays ? new Date(Date.now() + input.expiresInDays * 86_400_000) : null,
    })
    .returning()
    .get();
  return { token, apiToken: toApiToken(row) };
}

export function deleteApiToken(db: Db, userId: string, id: string): boolean {
  return (
    db
      .delete(apiTokens)
      .where(and(eq(apiTokens.id, id), eq(apiTokens.userId, userId)))
      .run().changes > 0
  );
}

/** The user and scope of a token, or null when it is unknown, expired, or its user disabled. */
export function findTokenUser(db: Db, token: string, now = new Date()) {
  if (!token.startsWith(API_TOKEN_PREFIX)) return null;
  const found = findTokenCredential(db, hashToken(token), undefined, now);
  if (!found) return null;
  if (!found.lastUsedAt || now.getTime() - found.lastUsedAt.getTime() > 60_000) {
    db.update(apiTokens).set({ lastUsedAt: now }).where(eq(apiTokens.id, found.scope.tokenId)).run();
  }
  return found;
}

export function findTokenCredential(db: DbLike, digest: string, tokenId?: string, now = new Date()) {
  const row = db
    .select({ t: apiTokens, user: users })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .where(and(eq(apiTokens.tokenHash, digest), tokenId ? eq(apiTokens.id, tokenId) : undefined))
    .get();
  if (!row || row.user.disabled || (row.t.expiresAt && row.t.expiresAt <= now)) return null;
  // A token always reaches its account's home page (own-space.ts).
  const account = row.user.role === "guest" ? undefined : accountSpaceOf(db, row.user.id);
  const workspaceIds = account ? [...row.t.workspaceIds, account] : row.t.workspaceIds;
  const scope: TokenScope = { tokenId: row.t.id, name: row.t.name, workspaceIds, readOnly: row.t.readOnly };
  return { user: row.user, scope, lastUsedAt: row.t.lastUsedAt };
}

// What a token can do: work with pages, databases, files, comments, recurring templates and search. Not: the account, sharing, public links,
// deleting for good, administration, other tokens.
const ALLOWED: [methods: string, path: RegExp][] = [
  ["GET", /^\/api\/auth\/me$/],
  ["GET", /^\/api\/capabilities$/],
  ["GET", /^\/api\/events$/],
  ["GET", /^\/api\/pages\/[^/]+\/surface(\/scopes\/[^/]+\/items)?$/],
  ["POST", /^\/api\/pages\/[^/]+\/surface\/ops$/],
  ["GET POST", /^\/api\/import\/files\/?$/],
  ["GET", /^\/api\/users$/],
  ["GET", /^\/api\/workspaces$/],
  ["GET", /^\/api\/workspaces\/[^/]+\/pages$/],
  ["GET", /^\/api\/search$/],
  ["GET", /^\/api\/items\/by-key\/[^/]+$/],
  ["GET", /^\/api\/attachments\/[^/]+$/],
  // The file reader (routes/annotations.ts): annotations, where you stopped reading, your reader settings.
  ["GET", /^\/api\/attachments\/[^/]+\/(info|thumbnail|references|annotations)$/],
  ["POST", /^\/api\/attachments\/[^/]+\/annotations\/batch$/],
  ["GET PUT PATCH DELETE", /^\/api\/attachments\/[^/]+\/annotations\/(?!batch$)[^/]+$/],
  ["GET PUT", /^\/api\/attachments\/[^/]+\/reading-state$/],
  ["GET PUT", /^\/api\/me\/reader-settings$/],
  ["GET POST", /^\/api\/pages\/[^/]+\/attachments$/],
  ["GET POST", /^\/api\/pages\/[^/]+\/web-links$/],
  ["PATCH DELETE", /^\/api\/pages\/[^/]+\/web-links\/[^/]+$/],
  ["GET POST", /^\/api\/pages\/[^/]+\/page-links$/],
  ["DELETE", /^\/api\/pages\/[^/]+\/page-links\/[^/]+$/],
  ["POST", /^\/api\/file-pages$/],
  ["GET POST", /^\/api\/pages$/],
  ["GET PATCH DELETE", /^\/api\/pages\/(?!shared$)[^/]+$/],
  ["GET PUT POST", /^\/api\/pages\/[^/]+\/content$/],
  ["POST", /^\/api\/pages\/[^/]+\/(move|restore|apply-template)$/],
  ["GET", /^\/api\/pages\/[^/]+\/(activity|body|backlinks|history(\/[^/]+)?)$/],
  ["GET POST", /^\/api\/pages\/[^/]+\/comments$/],
  ["POST", /^\/api\/pages\/[^/]+\/comments\/files$/],
  ["GET DELETE", /^\/api\/comments\/files\/[^/]+$/],
  ["POST", /^\/api\/comments\/threads\/[^/]+\/(replies|resolve)$/],
  // A comment by its id; "notifications" (the user's own, from every space) stays out of a token's reach.
  ["PATCH DELETE", /^\/api\/comments\/(?!notifications$)[^/]+$/],
  ["PUT DELETE", /^\/api\/comments\/[^/]+\/reactions\/[^/]+$/],
  ["GET PUT DELETE", /^\/api\/pages\/[^/]+\/recurrence$/],
  ["PUT DELETE", /^\/api\/automations\/[^/]+$/],
  ["POST", /^\/api\/automations\/[^/]+\/enabled$/],
  ["GET", /^\/api\/icons$/],
  // Keep the legacy capture path alongside its replacement.
  ["POST", /^\/api\/capture$/],
  ["GET POST", /^\/api\/inbox$/],
  ["POST", /^\/api\/pages\/[^/]+\/history\/[^/]+\/restore$/],
  ["GET POST", /^\/api\/databases$/],
  ["GET POST PUT PATCH DELETE", /^\/api\/databases\/[^/]+(\/.*)?$/],
];
// Reading with a request body: allowed to read-only tokens.
const READS = [/^\/api\/databases\/[^/]+\/query$/];

/**
 * Why a token can't make this request, or null when it can. `route` is the route the request matched, as registered
 * ("/api/pages/:id"; null when none did), never the address as sent: the router decodes "%73hared" to "shared", so a
 * test on the raw address could be dodged. "/api/pages/shared" is a route of its own, kept apart from "/api/pages/:id".
 */
export function tokenRefusal(scope: TokenScope, method: string, route: string | null): "not_allowed" | "read_only" | null {
  const m = method === "HEAD" ? "GET" : method;
  if (!route || !ALLOWED.some(([methods, re]) => methods.split(" ").includes(m) && re.test(route))) return "not_allowed";
  if (scope.readOnly && m !== "GET" && !READS.some((re) => re.test(route))) return "read_only";
  return null;
}

// What a change made with a token is, by method and route.
const ACTIONS: Record<string, AgentAction> = {
  "POST /api/pages": "page.create",
  "POST /api/file-pages": "page.create",
  "POST /api/pages/:id/surface/ops": "surface.edit",
  "PATCH /api/pages/:id": "page.update",
  "DELETE /api/pages/:id": "page.trash",
  "POST /api/pages/:id/move": "page.move",
  "POST /api/pages/:id/restore": "page.restore",
  "POST /api/pages/:id/apply-template": "page.template",
  "POST /api/pages/:id/history/:versionId/restore": "page.restoreVersion",
  "PUT /api/pages/:id/content": "content.replace",
  "POST /api/pages/:id/content": "content.append",
  "POST /api/pages/:id/attachments": "file.upload",
  "POST /api/pages/:id/web-links": "page.update",
  "PATCH /api/pages/:id/web-links/:linkId": "page.update",
  "DELETE /api/pages/:id/web-links/:linkId": "page.update",
  "POST /api/pages/:id/page-links": "page.update",
  "DELETE /api/pages/:id/page-links/:targetId": "page.update",
  "POST /api/pages/:pageId/comments": "comment.add",
  "POST /api/pages/:pageId/comments/files": "file.upload",
  "POST /api/comments/threads/:threadId/replies": "comment.add",
  "POST /api/comments/threads/:threadId/resolve": "comment.resolve",
  "PUT /api/pages/:id/recurrence": "recurrence.set",
  "DELETE /api/pages/:id/recurrence": "recurrence.remove",
  "PUT /api/attachments/:id/annotations/:annotationId": "annotation.set",
  "PATCH /api/attachments/:id/annotations/:annotationId": "annotation.set",
  "POST /api/attachments/:id/annotations/batch": "annotation.set",
  "DELETE /api/attachments/:id/annotations/:annotationId": "annotation.remove",
  "POST /api/databases": "database.create",
  "POST /api/databases/:id/rows": "row.create",
  "PATCH /api/databases/:id/rows/:rowId": "row.update",
  "POST /api/databases/:id/rows/bulk": "row.update",
  "POST /api/databases/:id/rows/delete": "row.trash",
};

/** What a successful request made with a token changed, or null when it only read. */
export function agentAction(method: string, route: string | undefined): AgentAction | null {
  if (
    !route ||
    method === "GET" ||
    method === "HEAD" ||
    ["/api/databases/:id/query", "/api/databases/:id/import/keys", "/api/databases/:id/presentation/preview"].includes(route)
  )
    return null;
  return ACTIONS[`${method} ${route}`] ?? (route.startsWith("/api/databases/") ? "database.update" : null);
}

/** Keeps the last 1000 changes made with a user's tokens. */
export function recordActivity(db: Db, entry: { userId: string; agent: string; action: AgentAction; pageId: string | null }) {
  db.insert(agentActivity)
    .values({ id: randomUUID(), ...entry })
    .run();
  const old = db
    .select({ id: agentActivity.id })
    .from(agentActivity)
    .where(eq(agentActivity.userId, entry.userId))
    .orderBy(desc(agentActivity.createdAt))
    .limit(1000)
    .offset(1000)
    .all();
  if (old.length)
    db.delete(agentActivity)
      .where(
        inArray(
          agentActivity.id,
          old.map((r) => r.id),
        ),
      )
      .run();
}

export function listActivity(db: Db, userId: string, limit = 100): AgentActivity[] {
  const rows = db.select().from(agentActivity).where(eq(agentActivity.userId, userId)).orderBy(desc(agentActivity.createdAt)).limit(limit).all();
  const chains = getPageChains(
    db,
    rows.flatMap((r) => r.pageId ?? []),
  );
  const role = pageRolesFromChains(db, [userId], chains);
  return rows.map((r) => {
    // A page out of reach reads like one deleted for good: not even its id is told.
    const page = r.pageId && atLeast(role(userId, r.pageId), "viewer") ? chains.get(r.pageId)![0]! : null;
    return {
      id: r.id,
      agent: r.agent,
      action: r.action as AgentAction,
      pageId: page?.id ?? null,
      pageTitle: page?.title ?? null,
      pageIcon: page?.icon ?? null,
      createdAt: r.createdAt.toISOString(),
    };
  });
}
