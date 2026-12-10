import { readFileSync } from "node:fs";
import { createPrivateKey } from "node:crypto";
import { apnsRouteSchema, isCanonicalBase64url } from "@nibloft/mobile-push-contract";
import { defaultDeliveryLimits, defaultQueueShare, type DeliveryLimits, type QueueShare, type RouteCredentials, type RouteSettings } from "./delivery/index.js";
import type { IngressOptions } from "./http.js";

export type RelayConfig = {
  databasePath: string;
  port: number;
  collapseKey: Uint8Array;
  budgetKey: Uint8Array;
  routes: Array<RouteSettings & { teamId: string; keyId: string; keyPath: string }>;
  limits?: Partial<DeliveryLimits>;
  share?: Partial<QueueShare>;
  ingress?: IngressOptions;
  stopTimeoutMs?: number;
};

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  return value as Record<string, unknown>;
}

function relayKey(value: unknown): Uint8Array {
  if (typeof value !== "string" || value.length !== 43 || !isCanonicalBase64url(value)) throw new Error("Expected a 32-byte relay key");
  return Buffer.from(value, "base64url");
}

export function loadConfig(path: string): RelayConfig {
  try {
    const input = object(JSON.parse(readFileSync(path, "utf8")));
    const { port, databasePath, stopTimeoutMs } = input;
    if (
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65_535 ||
      typeof databasePath !== "string" ||
      !databasePath ||
      databasePath === ":memory:" ||
      (stopTimeoutMs !== undefined &&
        (typeof stopTimeoutMs !== "number" || !Number.isInteger(stopTimeoutMs) || stopTimeoutMs < 1 || stopTimeoutMs > 2_147_483_647)) ||
      !Array.isArray(input.routes) ||
      input.routes.length > 16
    )
      throw new Error("Invalid relay configuration");
    const seen = new Set<string>();
    const routes = input.routes.map((value: unknown) => {
      const item = object(value);
      const route = apnsRouteSchema.parse({ topic: item.topic, environment: item.environment });
      const { teamId, keyId, keyPath, confirmTokenErrors } = item;
      if (
        typeof teamId !== "string" ||
        !/^[A-Z0-9]{10}$/.test(teamId) ||
        typeof keyId !== "string" ||
        !/^[A-Z0-9]{10}$/.test(keyId) ||
        typeof keyPath !== "string" ||
        (confirmTokenErrors !== undefined && typeof confirmTokenErrors !== "boolean")
      ) {
        throw new Error("Invalid APNs configuration");
      }
      const label = `${route.environment}/${route.topic}`;
      if (seen.has(label)) throw new Error("Duplicate APNs route");
      seen.add(label);
      return { ...route, teamId, keyId, keyPath, confirmTokenErrors };
    });
    const collapseKey = relayKey(input.collapseKey);
    const budgetKey = relayKey(input.budgetKey);
    if (Buffer.from(collapseKey).equals(budgetKey)) throw new Error("Use distinct relay keys");
    return {
      port,
      databasePath,
      stopTimeoutMs,
      collapseKey,
      budgetKey,
      routes,
      limits: numbers(input.limits, defaultDeliveryLimits),
      share: numbers(input.share, defaultQueueShare),
      ingress: numbers(input.ingress, { maxConnectionsPerAddress: 8, headersTimeoutMs: 1500, requestTimeoutMs: 4000 }),
    };
  } catch {
    // Config and parse failures can contain key material or local paths.
    throw new Error("Push relay configuration is invalid or unreadable");
  }
}

function numbers<T extends Record<string, number>>(value: unknown, fields: T): Partial<T> | undefined {
  if (value === undefined) return undefined;
  const values = object(value);
  for (const [key, number] of Object.entries(values)) {
    if (!Object.hasOwn(fields, key) || !Number.isSafeInteger(number) || Number(number) < 1) throw new Error("Invalid configuration limit");
  }
  return values as Partial<T>;
}

/** Admission replicas can parse config with the key files absent from their filesystem. */
export function loadWorkerRoutes(routes: RelayConfig["routes"]): RouteCredentials[] {
  try {
    return routes.map(({ keyPath, ...route }) => {
      const privateKey = readFileSync(keyPath, "utf8");
      const key = createPrivateKey(privateKey);
      if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("Invalid APNs key");
      return { ...route, privateKey };
    });
  } catch {
    throw new Error("APNs worker credentials are invalid or unreadable");
  }
}
