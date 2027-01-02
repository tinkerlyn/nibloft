import { z } from "zod";
import { signInBrandingFields } from "./branding.js";
import { PAGE_ROLES } from "./pages.js";

const version = z.int().positive();
const httpUrl = z.url({ protocol: /^https?$/ });
const flag = z.boolean().optional();

export const mobileIssuerSchema = httpUrl.refine((value) => value === value.trim() && /^https?:\/\/[^\s/?#@\\]+$/i.test(value), "Expected an HTTP(S) origin");

export const mobileOperationsSchema = z.object({
  sessions: z.object({ signIn: flag, refresh: flag, revoke: flag, password: flag }).optional(),
  access: z.object({ scopedRequests: flag }).optional(),
  library: z.object({ pageLinks: flag }).optional(),
  catalog: z.object({ snapshot: flag, libraryMetadata: flag, sidebarVersion: z.literal(1).optional(), sidebarExtras: flag, trash: flag, lifecycleRevisions: flag, coverRevisions: flag }).optional(),
  changes: z.object({ deltas: flag }).optional(),
  commands: z.object({
    pages: flag, rows: flag, offlineNotebook: flag, offlineFile: flag, sidebar: flag, inboxCapture: flag, views: flag, properties: flag, rowOrder: flag,
    deletePermanently: flag, setIcon: flag, setCover: flag, duplicateRow: flag, exactCellDependencies: flag, exactCellBases: flag, revisionsBatch: flag, rowPlace: flag, linkChanges: flag, rowTemplates: flag,
    /** The commands `webLink.*` and `pageLink.*`, and devices may read `GET /api/pages/:id/web-links` and `/page-links`. */
    links: flag,
    galleryCreate: flag, galleryPlacement: flag, galleryBlueprintVersion: version.optional(),
  }).optional(),
  documents: z
    .object({ snapshot: flag, snapshots: flag, updates: flag, strictUpdates: flag, changes: flag, links: flag, liveRead: flag, presence: flag, livePath: z.string().startsWith("/").optional() })
    .optional(),
  assets: z
    .object({
      manifest: flag,
      resumableUpload: flag,
      fileCellUpload: flag,
      /** The section "Files" of an item: its list, renaming and deleting are admitted, and an item takes plain attachment uploads. */
      pageFiles: flag,
      coverUpload: flag,
      coverGallery: flag,
      customIcons: flag,
      /** The cover preparation routes take `operationId` and replay a committed result for it. */
      coverReplay: flag,
      /** The largest file, in bytes, the cover upload route takes on this instance (`MAX_UPLOAD_MB`). */
      coverUploadMaxBytes: z.int().positive().optional(),
    })
    .optional(),
  annotations: z.object({ reconcile: flag }).optional(),
  database: z.object({ projection: flag, deltas: flag, people: flag, membership: flag, rowSearch: flag, itemKeys: flag, groups: flag, structure: flag, activity: flag, sections: flag }).optional(),
  surfaces: z.object({ read: flag, commands: flag }).optional(),
  personal: z
    .object({
      tasks: flag,
      taskSetDueDate: flag,
      taskSetAssignees: flag,
      taskAssigneeDirectory: flag,
      savedSearches: flag,
      reminders: flag,
      comments: flag,
      commentPages: flag,
      commentWrites: flag,
      commentFormats: flag,
      commentReactions: flag,
      commentFiles: flag,
      commentFileWrites: flag,
      notifications: flag,
      /** Every kind of notice with `includeNotices`, the commands `notices.*` and `page.watch`, and who watches a page. */
      notices: flag,
      /** The command `view.watch`, the views somebody watches, and adding others to those who watch a page. */
      watchedViews: flag,
      timer: flag,
      timerSync: flag,
      timerLogDestination: flag,
      timerTracking: flag,
      timerLogRenewal: flag,
      timerLogReuseNotice: flag,
      reminderBadge: flag,
      /** Which features are on in the person's spaces, with `includeSpaceFeatures`. */
      spaceFeatures: flag,
    })
    .optional(),
  spaceAdmin: z
    .object({
      spaces: flag,
      membership: flag,
      memberLookup: flag,
      tour: flag,
      setupAssistant: flag,
      bootstrap: flag,
      writeReceipts: flag,
      expectedRoles: flag,
      /** The browser's routes for the features of a space are admitted: their list and switch for its owners. */
      features: flag,
    })
    .optional(),
  sharing: z.object({ grants: flag, publicLinks: flag, forms: flag, writeReceipts: flag, expectedRoles: flag, emailLookup: flag }).optional(),
  contentAdmin: z.object({ history: flag, templates: flag, import: flag, export: flag }).optional(),
  actions: z
    .object({
      buttons: flag,
      forms: flag,
      automations: flag,
      revisions: flag,
      queueing: z
        .object({
          press: z.literal("definition"),
          submit: z.literal("definition"),
          run: z.literal("definition"),
          pause: z.literal("queueable"),
          resume: z.literal("queueable"),
          templateCopies: z.literal("online_only"),
          stepsAfterWebhooks: z.literal("online_only"),
        })
        .optional(),
    })
    .optional(),
  accountAdmin: z.object({ captureTarget: flag, preferences: flag, readerPreferences: flag, deletion: flag, security: flag, administration: flag, otherSessions: flag }).optional(),
  push: z.object({ registration: flag, contractVersion: version.optional(), relayOrigin: mobileIssuerSchema.optional() }).optional(),
});

export const mobileSharingExpectedRoleSchema = z.object({ expectedRole: z.enum(PAGE_ROLES).nullable().optional() });
export const mobileSharingConflictSchema = z.object({
  error: z.literal("sharing_role_conflict"),
  message: z.string(),
  currentRole: z.enum(PAGE_ROLES).nullable(),
});
export type MobileSharingConflict = z.infer<typeof mobileSharingConflictSchema>;

export const mobileContractRangeSchema = z
  .object({ contractVersion: version, minContractVersion: version })
  .refine(({ minContractVersion, contractVersion }) => minContractVersion <= contractVersion, {
    path: ["minContractVersion"],
    message: "Expected an ordered contract version range",
  });

export const mobileRedirectUriSchema = z
  .string()
  .max(2000)
  .refine((value) => {
    // Match these as original strings. Parsing is for syntax and safety, not canonicalization.
    if (!/^[a-z][a-z0-9+.-]*:/.test(value) || /[\s\p{Cc}?#%\\]/u.test(value)) return false;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    if (url.username || url.password) return false;
    if (url.protocol === "https:") return value === url.href && !!url.hostname;
    const scheme = url.protocol.slice(0, -1);
    return (
      (scheme === "nibloft" || (/^[a-z][a-z0-9.-]*$/.test(scheme) && /\.[a-z]/.test(scheme))) &&
      !["about", "data", "javascript", "file", "http", "blob"].includes(scheme) &&
      value === url.href &&
      url.pathname.startsWith("/") &&
      !url.pathname.startsWith("//")
    );
  });

const operatorAdmissionSchema = z.object({
  requestStepUp: z.literal(1),
  families: z.object({
    mail: flag,
    sso: flag,
    scimToken: flag,
    backupSchedule: flag,
    backupRun: flag,
    backupDownload: flag,
    userTwoFactor: flag,
    deviceRevocation: flag,
    pluginSettings: flag,
    coverSearch: flag,
    backupRestore: flag,
  }),
});

export const mobileDiscoverySchema = mobileContractRangeSchema.safeExtend({
  // Keep the exact configured issuer for OAuth comparisons. It must identify an HTTP(S) origin.
  issuer: mobileIssuerSchema,
  oauthMetadataUrl: httpUrl,
  oauthClient: z.object({ clientId: z.string().min(1), redirectUris: z.array(mobileRedirectUriSchema).min(1).max(10) }).optional(),
  instanceId: z.string().regex(/^[a-f0-9]{32}$/),
  version: z.string().min(1),
  sourceCodeUrl: httpUrl,
  branding: z.object({ name: z.string().min(1), logoUrl: z.string().nullable(), ...signInBrandingFields }),
  operations: mobileOperationsSchema,
  operatorAdmission: operatorAdmissionSchema.optional().catch(undefined),
  pageTypes: z.object({
    supported: z.array(z.string().min(1)),
    creatable: z.array(z.string().min(1)),
  }),
});

export type MobileContractRange = z.infer<typeof mobileContractRangeSchema>;
export type MobileDiscovery = z.infer<typeof mobileDiscoverySchema>;

export const mobileStepUpActionClass = z.enum(["account-security", "account-deletion", "administration-users", "administration-settings"]);
export type MobileStepUpActionClass = z.infer<typeof mobileStepUpActionClass>;
export const MOBILE_STEP_UP_DECLINED = "step_up_declined";

export const MOBILE_ACCESS_ERROR_STATUS = {
  invalid_input: 400,
  invalid_step_up: 400,
  request_error: 400,
  unauthorized: 401,
  bad_token: 401,
  access_token_expired: 401,
  session_expired: 401,
  session_revoked: 401,
  mobile_route_not_allowed: 403,
  step_up_required: 403,
  forbidden: 403,
  guest_forbidden: 403,
  bad_origin: 403,
  not_found: 404,
  page_trashed: 409,
  space_archived: 409,
  payload_too_large: 413,
  locked: 423,
  upgrade_required: 426,
  too_many_requests: 429,
  internal: 500,
  busy: 503,
  mobile_unavailable: 503,
} as const;

export type MobileAccessError =
  | { error: Exclude<keyof typeof MOBILE_ACCESS_ERROR_STATUS, "step_up_required" | "session_revoked">; message: string }
  | { error: "session_revoked"; message: string; reason?: "account_deleted" }
  | { error: "step_up_required"; message: string; actionClass: MobileStepUpActionClass };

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

export const MOBILE_CLIENT_ID = "nibloft-ipad";

export const mobileDeviceDetailsInput = z.object({
  deviceName: mobileDeviceText(80),
  platform: mobileDeviceText(32).optional(),
  appVersion: mobileDeviceText(40).optional(),
});

/**
 * What an app's browser sign-in sends to the approval page and on to the server, besides its client id: the iPad's
 * (`mobileAuthorizationInput`) and the desktop app's (`desktopAuthorizationInput`, `desktop-sign-in.ts`).
 */
export const appAuthorizationInput = z.object({
  redirectUri: z.string().min(1).max(2000),
  responseType: z.literal("code"),
  codeChallengeMethod: z.literal("S256"),
  codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
  state: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[!-~]+$/),
  ...mobileDeviceDetailsInput.shape,
});

export const mobileAuthorizationInput = appAuthorizationInput.extend({ clientId: z.literal(MOBILE_CLIENT_ID) });

function mobileDeviceText(max: number) {
  // Reject controls, including bidi overrides, while retaining ordinary names from all locales.
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !/[\p{Cc}\p{Bidi_Control}]/u.test(value));
}

export interface MobileDeviceSession {
  id: string;
  clientId: string;
  ssoIssuer?: string | null;
  deviceName: string;
  platform: string | null;
  appVersion: string | null;
  createdAt: string;
  lastUsedAt: string;
  lastIp: string;
  lastUserAgent: string | null;
  expiresAt: string;
  absoluteExpiresAt: string;
}

export interface MobileSessionActivity {
  id: string;
  action: "account.device_session_created" | "account.device_session_revoked" | "account.device_refresh_reused";
  createdAt: string;
  deviceName: string | null;
}
