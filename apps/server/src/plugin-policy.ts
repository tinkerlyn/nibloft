import { AsyncLocalStorage } from "node:async_hooks";
import { eq, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { listDescendants } from "./pages.js";
import { effectivePolicy, workspaceScope, type PolicyScope } from "./policy.js";
import { policyMessage } from "./policy-messages.js";

export function pluginsAllowed(db: DbLike, scope: PolicyScope, pluginId?: string): boolean {
  return policyAllowsPlugin(effectivePolicy(db, scope), pluginId);
}

/** The same for many plugins of one owner, with the policy read once. */
export function pluginsAllowedIn(db: DbLike, scope: PolicyScope): (pluginId?: string) => boolean {
  const policy = effectivePolicy(db, scope);
  return (pluginId) => policyAllowsPlugin(policy, pluginId);
}

function policyAllowsPlugin({ features, pluginAllowlist }: ReturnType<typeof effectivePolicy>, pluginId?: string): boolean {
  return features.plugins !== false && (pluginId === undefined || pluginAllowlist === undefined || pluginAllowlist.includes(pluginId));
}

export function requirePlugins(db: DbLike, scope: PolicyScope, pluginId?: string): void {
  if (!pluginsAllowed(db, scope, pluginId)) throw pluginsOff();
}

function pluginsOff() {
  return new HttpError(403, "plugins_off", policyMessage("plugins_off"));
}

// Keep attribution in process. Network requests cannot assign or override the plugin identity.
const pluginRequest = new AsyncLocalStorage<string>();

export function withPluginRequest<T>(id: string, run: () => T): T {
  return pluginRequest.run(id, run);
}

export function pluginRequestAllowsWorkspace(db: DbLike, workspaceId: string): boolean {
  const id = pluginRequest.getStore();
  return id === undefined || (!!workspaceId && pluginsAllowed(db, workspaceScope(db, workspaceId), id));
}

/** Some operations reach secondary pages without going through a reader's permission check. */
export function requirePluginRequestPage(db: DbLike, pageId: string): void {
  if (pluginRequest.getStore() === undefined) return;
  const page = db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).get();
  if (page && !pluginRequestAllowsWorkspace(db, page.workspaceId)) throw notFound();
}

export function requirePluginRequestDescendants(db: DbLike, pageId: string): void {
  if (pluginRequest.getStore() === undefined) return;
  const spaces = new Set(listDescendants(db, pageId).map((page) => page.workspaceId));
  for (const workspaceId of spaces) if (!pluginRequestAllowsWorkspace(db, workspaceId)) throw notFound();
}

/** What a page's space allows of the formula functions of plugins: another result is due when it changes. */
export function pluginFormulaPolicy(db: DbLike, pageId: string | undefined) {
  return withPluginFormulaScope(db, pageId, () => {
    const { features, pluginAllowlist } = formulaPolicy.getStore()!();
    return [features.plugins, pluginAllowlist];
  });
}

const formulaPolicy = new AsyncLocalStorage<() => ReturnType<typeof effectivePolicy>>();

export function withPluginFormulaScope<T>(db: DbLike, pageId: string | undefined, run: () => T): T {
  let policy: ReturnType<typeof effectivePolicy> | undefined;
  return formulaPolicy.run(() => {
    if (policy) return policy;
    const page = pageId && db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).get();
    return (policy = effectivePolicy(db, page ? workspaceScope(db, page.workspaceId) : { kind: "instance" }));
  }, run);
}

export function formulaPluginAllowed(db: DbLike, id: string): boolean {
  const policy = formulaPolicy.getStore()?.() ?? effectivePolicy(db, { kind: "instance" });
  return policyAllowsPlugin(policy, id);
}

// Internal requests can historically call any API. These operations have known resource checks,
// including filtering workspace/database listings and checking secondary relation and view targets.
const scopedPluginRoutes = new Map([
  ["/api/auth/me", ["GET"]],
  ["/api/users", ["GET"]],
  ["/api/workspaces", ["GET"]],
  ["/api/pages", ["POST"]],
  ["/api/pages/:id", ["GET", "PATCH", "DELETE"]],
  ["/api/pages/:id/body", ["GET"]],
  ["/api/pages/:id/content", ["GET", "PUT", "POST"]],
  ["/api/databases", ["GET", "POST"]],
  ["/api/databases/:id", ["GET"]],
  ["/api/databases/:id/query", ["POST"]],
  ["/api/databases/:id/properties", ["GET", "POST"]],
  ["/api/databases/:id/properties/:propId", ["PATCH", "DELETE"]],
  ["/api/databases/:id/rows", ["POST"]],
  ["/api/databases/:id/rows/:rowId", ["GET", "PATCH"]],
  ["/api/databases/:id/rows/bulk", ["POST"]],
  ["/api/databases/:id/rows/delete", ["POST"]],
  ["/api/databases/:id/views", ["POST"]],
  ["/api/databases/:id/views/:viewId", ["PATCH", "DELETE"]],
]);

export function requirePluginRequestRoute(db: DbLike, method: string, route: string | undefined) {
  const id = pluginRequest.getStore();
  if (id === undefined || !route || scopedPluginRoutes.get(route.replace(/\/$/, ""))?.includes(method)) return;
  const hasTeamDenial = db.get(sql`
    SELECT 1 FROM policies
    WHERE team_id IS NOT NULL AND (
      json_extract(features, '$.plugins') = 0 OR (
        plugin_allowlist IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM json_each(plugin_allowlist) WHERE value = ${id}
        )
      )
    ) LIMIT 1
  `);
  if (hasTeamDenial) throw pluginsOff();
}
