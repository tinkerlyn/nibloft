import type { DeviceRouteScope, RegisteredMobileScope } from "../../access/registry.js";

type AccountScope = Extract<DeviceRouteScope, { kind: "account" }>;

const deviceRoutes = {
  "GET /api/groups": "viewer",
  "GET /api/users/lookup": "viewer",
  "DELETE /api/pages/:id/group-shares/:groupId": "full",
  "PUT /api/pages/:id/group-shares": "full",
  "DELETE /api/pages/:id/guests/:invitationId": "full",
  "POST /api/pages/:id/guests": "full",
  "DELETE /api/pages/:id/shares/:userId": "full",
  "GET /api/pages/:id/shares": "viewer",
  "PUT /api/pages/:id/shares": "full",
  "DELETE /api/pages/:id/public-link": "full",
  "GET /api/pages/:id/public-link": "full",
  "PUT /api/pages/:id/public-link": "full",
  "DELETE /api/buttons/public-link": "editor",
  "GET /api/buttons/public-link": "editor",
  "PUT /api/buttons/public-link": "editor",
} as const satisfies Record<string, AccountScope["minimum"]>;

const publicReads = [
  "/api/public/:token",
  "/api/public/:token/attachments/:id",
  "/api/public/:token/databases/:id",
  "/api/public/:token/pages/:pageId",
  "/api/public/:token/pages/:pageId/file",
  "/api/public/:token/pages/:pageId/surface",
  "/api/public/:token/pages/:pageId/surface/scopes/:scopeId/items",
  "/api/forms/:token",
] as const;

const publicWrites = ["POST /api/public/:token/unlock", "POST /api/forms/:token", "POST /api/forms/:token/unlock"] as const;

export const sharingPublicRoutes = new Set<string>([...publicReads.flatMap((route) => [`GET ${route}`, `HEAD ${route}`]), ...publicWrites]);

// These exact handlers authorize the page, including databases and rows. They also bind
// recipient and invitation IDs, or the form's page and block, using the browser's rules.
function sharingScope(key: string, minimum: AccountScope["minimum"]): RegisteredMobileScope {
  const [method, route] = key.split(" ") as [AccountScope["methods"][number], string];
  return {
    credentials: "legacy",
    device: {
      credentials: "device",
      kind: "account",
      target: "self",
      methods: [method],
      minimum,
      guests: { method, route },
    },
  };
}

export const sharingCompatibility = new Map<string, RegisteredMobileScope>([
  ...Object.entries(deviceRoutes).map(([key, minimum]) => [key, sharingScope(key, minimum)] as const),
  ...[...sharingPublicRoutes].map((key) => [key, { credentials: "legacy", ignoreDeviceBearer: true }] as const),
]);
