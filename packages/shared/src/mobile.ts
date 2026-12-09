import { z } from "zod";

const version = z.int().positive();
const httpUrl = z.url({ protocol: /^https?$/ });
const flag = z.boolean().optional();

export const mobileIssuerSchema = httpUrl.refine((value) => value === value.trim() && /^https?:\/\/[^\s/?#@\\]+$/i.test(value), "Expected an HTTP(S) origin");

export const mobileOperationsSchema = z.object({
  sessions: z.object({ signIn: flag, refresh: flag, revoke: flag }).optional(),
  access: z.object({ scopedRequests: flag }).optional(),
  catalog: z.object({ snapshot: flag }).optional(),
  changes: z.object({ deltas: flag }).optional(),
  commands: z.object({ pages: flag, rows: flag }).optional(),
  documents: z.object({ snapshot: flag, updates: flag, liveRead: flag, presence: flag }).optional(),
  assets: z.object({ manifest: flag, resumableUpload: flag }).optional(),
  annotations: z.object({ reconcile: flag }).optional(),
  database: z.object({ projection: flag }).optional(),
  surfaces: z.object({ read: flag, commands: flag }).optional(),
  personal: z.object({ tasks: flag, reminders: flag, comments: flag, timer: flag }).optional(),
  sharing: z.object({ grants: flag, publicLinks: flag, forms: flag }).optional(),
  contentAdmin: z.object({ history: flag, templates: flag, import: flag, export: flag }).optional(),
  actions: z.object({ buttons: flag, automations: flag }).optional(),
  accountAdmin: z.object({ preferences: flag, deletion: flag, security: flag, administration: flag }).optional(),
  push: z.object({ registration: flag }).optional(),
});

export const mobileContractRangeSchema = z
  .object({ contractVersion: version, minContractVersion: version })
  .refine(({ minContractVersion, contractVersion }) => minContractVersion <= contractVersion, {
    path: ["minContractVersion"],
    message: "Expected an ordered contract version range",
  });

export const mobileDiscoverySchema = mobileContractRangeSchema.safeExtend({
  // Keep the exact configured issuer for OAuth comparisons. It must identify an HTTP(S) origin.
  issuer: mobileIssuerSchema,
  oauthMetadataUrl: httpUrl,
  oauthClient: z.object({ clientId: z.string().min(1), redirectUri: z.url({ protocol: /^https$/ }) }).optional(),
  instanceId: z.string().regex(/^[a-f0-9]{32}$/),
  version: z.string().min(1),
  sourceCodeUrl: httpUrl,
  branding: z.object({ name: z.string().min(1), logoUrl: z.string().nullable() }),
  operations: mobileOperationsSchema,
  pageTypes: z.object({
    supported: z.array(z.string().min(1)),
    creatable: z.array(z.string().min(1)),
  }),
});

export type MobileContractRange = z.infer<typeof mobileContractRangeSchema>;
export type MobileDiscovery = z.infer<typeof mobileDiscoverySchema>;
export type MobileOperations = z.infer<typeof mobileOperationsSchema>;

export type MobileNegotiation =
  | { state: "compatible"; version: number; descriptor: MobileDiscovery }
  | { state: "update_app" }
  | { state: "update_server" }
  | { state: "not_mobile_endpoint" }
  | { state: "malformed" };

/** Negotiate the stable envelope before reading any fields whose shape could change in a future version. */
export function negotiateMobileContract(payload: unknown, app: MobileContractRange): MobileNegotiation {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { state: "not_mobile_endpoint" };
  if (!Object.hasOwn(payload, "contractVersion") && !Object.hasOwn(payload, "minContractVersion")) {
    return "error" in payload && payload.error === "mobile_unavailable" ? { state: "update_server" } : { state: "not_mobile_endpoint" };
  }
  const range = mobileContractRangeSchema.safeParse(payload);
  if (!range.success) return { state: "malformed" };
  if (range.data.minContractVersion > app.contractVersion) return { state: "update_app" };
  if (range.data.contractVersion < app.minContractVersion) return { state: "update_server" };

  const descriptor = mobileDiscoverySchema.safeParse(payload);
  return descriptor.success
    ? { state: "compatible", version: Math.min(app.contractVersion, range.data.contractVersion), descriptor: descriptor.data }
    : { state: "malformed" };
}
