import type { RegisteredMobileScope } from "../../access/registry.js";

/**
 * The routes of features that a device may use (space-features.ts has the question each of them asks first). Which features are on
 * comes with the personal stream: these are for what somebody looks at, asked for when they do, never by a sync.
 */
const reads = ["/api/features/product_management/progress/:pageId"] as const;

export const featureCompatibility = new Map<string, RegisteredMobileScope>(
  reads.map((route) => [
    `GET ${route}`,
    {
      credentials: "legacy",
      device: { credentials: "device", kind: "account", target: "self", methods: ["GET"], minimum: "viewer", guests: { method: "GET", route } },
    },
  ]),
);
