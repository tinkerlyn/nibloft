import type { DeviceRouteScope, RegisteredMobileScope } from "../../access/registry.js";

const browserAdmission = [
  ["GET", "/api/pages/:id/recurrence"],
  ["PUT", "/api/pages/:id/recurrence"],
  ["DELETE", "/api/pages/:id/recurrence"],
  ["POST", "/api/databases/:id/templates"],
  ["PUT", "/api/databases/:id/default-template"],
  ["GET", "/api/pages/:id/export"],
  ["GET", "/api/workspaces/:id/export"],
  ["GET", "/api/databases/:id/export"],
  ["POST", "/api/databases/:id/import"],
  ["POST", "/api/databases/:id/import/keys"],
  ["POST", "/api/databases/:id/presentation/preview"],
  ["GET", "/api/databases/:id/properties/:propId/numbering"],
  ["PUT", "/api/databases/:id/properties/:propId/meaning"],
  ["PUT", "/api/databases/:id/structure"],
  ["GET", "/api/items/by-key/:key"],
  ["GET", "/api/pages/:id/links"],
  // The section "Links" of a page: what it has there, as its reader may see it. Devices change it by commands.
  ["GET", "/api/pages/:id/web-links"],
  ["GET", "/api/pages/:id/page-links"],
  ["GET", "/api/pages/:id/activity"],
  ["GET", "/api/pages/:id/attachments"],
  ["PATCH", "/api/pages/:id/attachments/:fileId"],
  ["DELETE", "/api/pages/:id/attachments/:fileId"],
  ["GET", "/api/pages/:id/watch"],
  ["GET", "/api/pages/:id/watch/people"],
  ["POST", "/api/pages/:id/watch/people"],
  ["GET", "/api/account/watched-views"],
  ["POST", "/api/file-pages"],
  ["GET", "/api/import/files"],
  ["POST", "/api/import/files"],
  ["POST", "/api/import/files/:id/undo"],
] as const;

export const contentAdminCompatibility = new Map<string, RegisteredMobileScope>(
  browserAdmission.map(([method, route]) => {
    const device: DeviceRouteScope = {
      credentials: "device",
      kind: "account",
      target: "self",
      minimum: method === "GET" ? "viewer" : "full",
      methods: [method],
      guests: { method, route },
    };
    return [`${method} ${route}`, { credentials: "legacy", device }];
  }),
);
