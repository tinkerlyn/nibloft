import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import type { buildApp } from "../src/app.js";
import type { Db } from "../src/db/index.js";
import type { Delivery } from "../src/event-delivery.js";
import type { Told } from "../src/feature-work.js";
import type { LinkProvider } from "../src/link-providers.js";
import type { FeatureSpace, FeatureUse, SpaceFeature } from "../src/space-features.js";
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
  delivered: Delivery<Told>[];
  /** Spaces, with what each was started with. */
  jobs?: [string, unknown][];
  /** After noting the event, the round or the job. */
  deliver?: (delivery: Delivery<Told>, space: FeatureSpace) => unknown;
  round?: (space: FeatureSpace, delivery: Delivery<null>) => unknown;
  job?: (delivery: Delivery<any>, space: FeatureSpace) => unknown;
  /** How long an attempt of the job and the timer may take. */
  seconds?: number;
  linkProviders?: readonly LinkProvider[];
}

/** "Repositories" of the feature: its own things, each in a space. */
export const repositories = new Map<string, string>();

export function probe(calls: Calls): SpaceFeature {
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
    linkProviders: () => calls.linkProviders ?? [],
    handlers: () => [
      {
        name: "probe-rows",
        label: () => "Probe",
        reach: "inside",
        wants: { rows: { columns: ["tracker.type"], keep: ["tracker.estimate"] } },
        deliver: async (delivery, space) => {
          calls.delivered.push(delivery);
          await calls.deliver?.(delivery, space);
        },
      },
      {
        name: "probe-others",
        label: () => "Probe",
        reach: "inside",
        wants: { events: ["probe.happened"] },
        deliver: (delivery) => void calls.delivered.push(delivery),
      },
    ],
    jobs: () => [
      {
        name: "probe-job",
        label: () => "Probe job",
        reach: "inside",
        seconds: calls.seconds,
        run: async (delivery, space) => {
          calls.jobs?.push([space.workspaceId, delivery.decision]);
          await calls.job?.(delivery, space);
        },
      },
      {
        name: "probe-send",
        label: () => "Probe request",
        reach: "outside",
        run: (delivery, space) => void calls.jobs?.push([space.workspaceId, delivery.decision]),
      },
    ],
    timers: () => [
      {
        name: "probe-round",
        label: () => "Probe timer",
        every: 60_000,
        seconds: calls.seconds,
        run: async (delivery, space) => {
          calls.rounds.push(space.workspaceId);
          await calls.round?.(space, delivery);
        },
      },
    ],
    notices: [
      { kind: "done", label: () => "Something is done" },
      { kind: "late", label: () => "Something is late" },
    ],
  };
}

interface ProbeOptions extends Pick<Parameters<typeof buildApp>[0], "mailSender"> {
  /** A database that is there already: on a file, for a server that is started again. */
  db?: Db;
  /** Another feature than the probe as it is. */
  change?: (feature: SpaceFeature) => SpaceFeature;
}

/** The feature's folder, as the server looks for it at its start. */
export function writeManifest(root: string, manifest: Record<string, unknown> = MANIFEST) {
  const folder = path.join(root, String(manifest.id));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(folder, "server.js"), "export function activate() {}");
}

/** A server whose only plugins are `manifests` ("probe" if not said), with the probe in its list of features. */
export async function makeProbeApp(
  calls: Calls,
  manifests: Record<string, unknown>[] = [MANIFEST],
  installed: Record<string, unknown>[] = [],
  linkProviders: readonly LinkProvider[] = [],
  more: ProbeOptions = {},
) {
  const { db, mailSender, change = (feature) => feature } = more;
  const dir = makeTestTempDir("nibloft-space-features-");
  for (const manifest of manifests) writeManifest(dir, manifest);
  vi.stubEnv("BUILTIN_PLUGINS_DIR", dir);
  try {
    return await makeApp(
      (dataDir) => installed.forEach((manifest) => writeManifest(path.join(dataDir, "plugins"), manifest)),
      {},
      { spaceFeatures: [change(probe(calls))], linkProviders, mailSender },
      db,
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
