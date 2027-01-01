import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { pages } from "../src/db/schema.js";
import type { Delivery } from "../src/event-delivery.js";
import type { LinkProvider } from "../src/link-providers.js";
import type { FeatureSpace, FeatureTimer, FeatureUse, SpaceFeature } from "../src/space-features.js";
import { makeApp } from "./helpers.js";

/** A feature for spaces that exists in tests only, with one of everything. */
export const MANIFEST = {
  id: "probe",
  name: { en: "Probe", fr: "Sonde" },
  version: "1.0.0",
  description: "Only for tests.",
  scope: "space",
  settings: [
    { key: "unit", label: "Unit", type: "select", default: "points", options: ["points", "hours"].map((value) => ({ value, label: value })) },
    { key: "secret", label: "Secret", type: "password" },
  ],
};

/** What the feature did: nothing may be added while it is off. */
export interface Calls {
  routes: { route: string; use: FeatureUse }[];
  rounds: string[];
  asked: string[];
  delivered: Delivery[];
  /** Instead of noting the event or the round. */
  deliver?: (delivery: Delivery) => unknown;
  round?: (space: FeatureSpace) => unknown;
  linkProviders?: readonly LinkProvider[];
}

/** "Repositories" of the feature: its own things, each in a space. */
export const repositories = new Map<string, string>();

export function probe(calls: Calls): SpaceFeature & { timers: FeatureTimer[] } {
  const answer = (route: string) => (use: FeatureUse) => {
    calls.routes.push({ route, use });
    return { route, space: use.workspaceId, settings: use.settings() };
  };
  return {
    id: "probe",
    routes: [
      { method: "GET", path: "/items/:itemId", things: { itemId: "page" }, role: "viewer", handler: answer("read") },
      { method: "PATCH", path: "/items/:itemId", things: { itemId: "page" }, role: "editor", handler: answer("change") },
      { method: "DELETE", path: "/items/:itemId", things: { itemId: "page" }, role: "full", handler: answer("delete") },
      { method: "PUT", path: "/items/:itemId/project/:projectId", things: { itemId: "page", projectId: "page" }, role: "editor", handler: answer("link") },
      {
        method: "POST",
        path: "/items/:itemId/project",
        things: { itemId: "page" },
        role: "editor",
        // What a body names is asked about by the handler.
        handler: (use, req) => {
          use.page((req.body as { projectId: string }).projectId, "viewer");
          return answer("link by body")(use);
        },
      },
      { method: "GET", path: "/spaces/:spaceId/report", things: { spaceId: "space" }, role: "viewer", handler: answer("report") },
      {
        method: "GET",
        path: "/repositories/:repositoryId",
        things: { repositoryId: (_db, id) => repositories.get(id) },
        role: "viewer",
        handler: answer("repository"),
      },
    ],
    timers: [
      {
        every: 60_000,
        run: async (space) => {
          calls.rounds.push(space.workspaceId);
          await calls.round?.(space);
        },
      },
    ],
    linkProviders: () => calls.linkProviders ?? [],
    handlers: () => [
      {
        name: "probe-rows",
        label: () => "Probe",
        reach: "inside",
        rows: (tx) => (change) => {
          calls.asked.push(tx.select({ id: pages.workspaceId }).from(pages).where(eq(pages.id, change.rowId)).get()!.id);
          return { decision: null };
        },
        deliver: async (delivery) => {
          calls.delivered.push(delivery);
          await calls.deliver?.(delivery);
        },
      },
      {
        name: "probe-others",
        label: () => "Probe",
        reach: "inside",
        others: () => () => ({ decision: null }),
        deliver: (delivery) => void calls.delivered.push(delivery),
      },
    ],
  };
}

/** A server whose only plugins are `manifests` ("probe" if not said), with the probe in its list of features. */
export async function makeProbeApp(
  calls: Calls,
  manifests: Record<string, unknown>[] = [MANIFEST],
  installed: Record<string, unknown>[] = [],
  linkProviders: readonly LinkProvider[] = [],
) {
  const dir = makeTestTempDir("nibloft-space-features-");
  const write = (root: string, manifest: Record<string, unknown>) => {
    const folder = path.join(root, String(manifest.id));
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifest));
    fs.writeFileSync(path.join(folder, "server.js"), "export function activate() {}");
  };
  for (const manifest of manifests) write(dir, manifest);
  vi.stubEnv("BUILTIN_PLUGINS_DIR", dir);
  try {
    return await makeApp(
      (dataDir) => installed.forEach((manifest) => write(path.join(dataDir, "plugins"), manifest)),
      {},
      { spaceFeatures: [probe(calls)], linkProviders },
    );
  } finally {
    vi.unstubAllEnvs();
    removeTestTempDirSync(dir);
  }
}

/** Every route of every feature the server has, with an address made of these things. */
export const routesOf = (app: FastifyInstance, { page, space, own }: { page: string; space: string; own: string }) =>
  app.spaceFeatures.all.flatMap(({ id, routes = [] }) =>
    routes.map((route) => ({
      method: route.method,
      url: `/api/features/${id}${route.path.replace(/:(\w+)/g, (_, name: string) => {
        const thing = route.things[name];
        return thing === "page" ? page : thing === "space" ? space : own;
      })}`,
    })),
  );
