import type { DeviceRouteScope, RegisteredMobileScope } from "../../access/registry.js";

type Method = DeviceRouteScope["methods"][number];
const memberLookupRoute = "/api/workspaces/:id/member-lookup";
const routes = [
  ["POST", "/api/workspaces"],
  ["PATCH", "/api/workspaces/:id"],
  ["DELETE", "/api/workspaces/:id"],
  ["GET", "/api/workspaces/:id/members"],
  ["GET", memberLookupRoute],
  ["PUT", "/api/workspaces/:id/members"],
  ["DELETE", "/api/workspaces/:id/members/:userId"],
  ["PUT", "/api/workspaces/:id/groups"],
  ["DELETE", "/api/workspaces/:id/groups/:groupId"],
  // Their list and switch, for owners. A switch says what it is to be, so one sent twice changes nothing more: no receipt.
  ["GET", "/api/workspaces/:id/features"],
  ["PATCH", "/api/workspaces/:id/features/:feature"],
  ["GET", "/api/onboarding"],
  ["POST", "/api/onboarding/tour/done"],
  ["GET", "/api/admin/setup"],
  ["POST", "/api/admin/setup/done"],
] as const satisfies readonly (readonly [Method, string])[];

// The shared handlers own resource permission checks and their 404 semantics. Account admission
// lets a live device replay its own stored acknowledgement after the resource grant is gone.
export const spaceAdminCompatibility = new Map<string, RegisteredMobileScope>(
  routes.map(([method, route]) => {
    const device: DeviceRouteScope = {
      credentials: "device",
      kind: "account",
      target: "self",
      methods: [method],
      minimum: method === "GET" ? "viewer" : "full",
      guests: { method, route },
    };
    return [`${method} ${route}`, route === memberLookupRoute ? device : { credentials: "legacy", device }];
  }),
);

spaceAdminCompatibility.set("POST /api/teams/:teamId/workspaces", {
  credentials: "legacy",
  device: { credentials: "device", kind: "account", target: "self", methods: ["POST"], minimum: "full", guests: false },
});
