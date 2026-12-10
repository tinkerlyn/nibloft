import { readFileSync } from "node:fs";
import { createHmac, createPrivateKey } from "node:crypto";
import { isIP } from "node:net";
import { apnsRouteSchema, isCanonicalBase64url } from "@nibloft/mobile-push-contract";
import { defaultDeliveryLimits, defaultQueueShare, type DeliveryLimits, type QueueShare, type RouteCredentials, type RouteSettings } from "./delivery/index.js";
import type { IngressOptions } from "./http.js";
import { canonicalAddress } from "./enrollment/source.js";

export type RelayConfig = {
  databasePath: string;
  port: number;
  host?: string;
  collapseKey: Uint8Array;
  budgetKey: Uint8Array;
  nonceKey?: Uint8Array;
  routes: Array<RouteSettings & { teamId: string; keyId: string; keyPath: string }>;
  limits?: Partial<DeliveryLimits>;
  share?: Partial<QueueShare>;
  ingress?: IngressOptions;
  stopTimeoutMs?: number;
  admin?: { port: number; tokenPath: string };
  revocationsPath: string;
  challengeRenewalReserve?: number;
};

export class MissingRevocationsPath extends Error {
  constructor() {
    super("revocationsPath is required for every relay role");
  }
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  return value as Record<string, unknown>;
}

function relayKey(value: unknown): Uint8Array {
  if (typeof value !== "string" || value.length !== 43 || !isCanonicalBase64url(value)) throw new Error("Expected a 32-byte relay key");
  return Buffer.from(value, "base64url");
}

function validPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535;
}

function secret(input: Record<string, unknown>, name: string) {
  const path = input[`${name}Path`];
  if (path === undefined) return input[name];
  if (typeof path !== "string" || input[name] !== undefined) throw new Error("Invalid relay key input");
  return readFileSync(path, "utf8").trim();
}

export function configNonceKey(config: RelayConfig) {
  return config.nonceKey ?? createHmac("sha256", config.budgetKey).update("nibloft-push/1/nonce-key").digest();
}

export function loadConfig(path: string): RelayConfig {
  try {
    const input = object(JSON.parse(readFileSync(path, "utf8")));
    const { port, host, databasePath, stopTimeoutMs, challengeRenewalReserve, revocationsPath } = input;
    if (typeof revocationsPath !== "string" || !revocationsPath.trim()) throw new MissingRevocationsPath();
    if (
      !validPort(port) ||
      (host !== undefined && (typeof host !== "string" || !isIP(host))) ||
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
    const collapseKey = relayKey(secret(input, "collapseKey"));
    const budgetKey = relayKey(secret(input, "budgetKey"));
    const nonceSecret = secret(input, "nonceKey");
    const nonceKey = nonceSecret === undefined ? undefined : relayKey(nonceSecret);
    if (Buffer.from(collapseKey).equals(budgetKey) || (nonceKey && (Buffer.from(nonceKey).equals(collapseKey) || Buffer.from(nonceKey).equals(budgetKey))))
      throw new Error("Use distinct relay keys");
    const limits = numbers(input.limits, defaultDeliveryLimits);
    const maximum = limits?.challengeRecords ?? defaultDeliveryLimits.challengeRecords;
    const reserve = challengeRenewalReserve === undefined ? Math.max(1, Math.floor(maximum / 5)) : challengeRenewalReserve;
    if (typeof reserve !== "number" || !Number.isSafeInteger(reserve) || reserve < 1 || reserve >= maximum) throw new Error("Invalid renewal reserve");
    const ingress = input.ingress === undefined ? undefined : object(input.ingress);
    const { trustedProxy, ...ingressNumbers } = ingress ?? {};
    let proxy: IngressOptions["trustedProxy"];
    if (trustedProxy !== undefined) {
      const { addresses, header } = object(trustedProxy);
      if (
        !Array.isArray(addresses) ||
        addresses.length === 0 ||
        addresses.length > 64 ||
        !addresses.every((ip: unknown) => typeof ip === "string" && canonicalAddress(ip)) ||
        typeof header !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/.test(header)
      )
        throw new Error("Invalid trusted proxy configuration");
      proxy = { addresses, header: header.toLowerCase() };
    }
    let admin: RelayConfig["admin"];
    if (input.admin !== undefined) {
      const { port: operatorPort, tokenPath } = object(input.admin);
      if (!validPort(operatorPort) || operatorPort === port || typeof tokenPath !== "string" || !tokenPath) throw new Error("Invalid operator configuration");
      admin = { port: operatorPort, tokenPath };
    }
    return {
      port,
      host,
      databasePath,
      stopTimeoutMs,
      collapseKey,
      budgetKey,
      nonceKey,
      routes,
      limits,
      share: numbers(input.share, defaultQueueShare),
      ingress: { ...numbers(ingressNumbers, { maxConnectionsPerAddress: 8, headersTimeoutMs: 1500, requestTimeoutMs: 4000 }), trustedProxy: proxy },
      admin,
      revocationsPath,
      challengeRenewalReserve: reserve,
    };
  } catch (error) {
    // Config and parse failures can contain key material or local paths.
    if (error instanceof MissingRevocationsPath) throw error;
    throw new Error("Push relay configuration is invalid or unreadable");
  }
}

export function loadAdminToken(path: string) {
  try {
    const token = readFileSync(path, "utf8").trim();
    relayKey(token);
    return token;
  } catch {
    throw new Error("Operator credential is invalid or unreadable");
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
