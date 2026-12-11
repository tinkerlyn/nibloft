import type { MobileStepUpActionClass } from "@nibloft/shared";
import type { DeviceRouteScope, RegisteredMobileScope } from "../../access/registry.js";
import { operatorRoutes } from "./operator.js";

export type AccountAdminPolicy = {
  administrator?: true;
  stepUp?: MobileStepUpActionClass;
  exceptSelfDevice?: true;
  operatorRequest?: true;
};

const accountRoutes = {
  "GET /api/auth/me": {},
  "PATCH /api/auth/me": {},
  "PUT /api/auth/me/sidebar": {},
  "POST /api/auth/me/avatar": {},
  "DELETE /api/auth/me/avatar": {},
  "GET /api/users/:id/avatar": {},
  "POST /api/auth/logout-everywhere": { stepUp: "account-security" },
  "GET /api/auth/passkeys": {},
  "POST /api/auth/passkeys/options": { stepUp: "account-security" },
  "POST /api/auth/passkeys": { stepUp: "account-security" },
  "PATCH /api/auth/passkeys/:id": { stepUp: "account-security" },
  "DELETE /api/auth/passkeys/:id": { stepUp: "account-security" },
  "GET /api/auth/2fa": {},
  "POST /api/auth/2fa/setup": { stepUp: "account-security" },
  "POST /api/auth/2fa/enable": { stepUp: "account-security" },
  "POST /api/auth/2fa/disable": { stepUp: "account-security" },
  "POST /api/auth/2fa/recovery-codes": { stepUp: "account-security" },
  "GET /api/account/email": {},
  "PUT /api/account/email": {},
  "GET /api/tokens": {},
  "GET /api/tokens/activity": {},
  "POST /api/tokens": { stepUp: "account-security" },
  "DELETE /api/tokens/:id": { stepUp: "account-security" },
  "POST /api/oauth/authorize": { stepUp: "account-security" },
  "GET /api/plugins/accounts": {},
  "DELETE /api/plugins/accounts/:id": { stepUp: "account-security" },
} as const satisfies Record<string, AccountAdminPolicy>;

const instanceRoutes = {
  "GET /api/branding": {},
  "GET /api/branding/logo": {},
  "POST /api/admin/branding/logo": { administrator: true, stepUp: "administration-settings" },
  "DELETE /api/admin/branding/logo": { administrator: true, stepUp: "administration-settings" },
  "GET /api/admin/users": { administrator: true },
  "GET /api/admin/guests": { administrator: true },
  "PATCH /api/admin/users/:id": { administrator: true, stepUp: "administration-users" },
  "GET /api/admin/invitations": { administrator: true },
  "POST /api/admin/invitations": { administrator: true, stepUp: "administration-users" },
  "DELETE /api/admin/invitations/:id": { administrator: true, stepUp: "administration-users" },
  "GET /api/admin/settings": { administrator: true },
  "PUT /api/admin/settings": { administrator: true, stepUp: "administration-settings" },
  "GET /api/admin/backups/schedule": { administrator: true },
  "DELETE /api/admin/backups/schedule": { administrator: true, stepUp: "administration-settings" },
  "GET /api/admin/mail": { administrator: true },
  "DELETE /api/admin/mail": { administrator: true, stepUp: "administration-settings" },
  "POST /api/admin/mail/test": { administrator: true, stepUp: "administration-settings" },
  "GET /api/admin/sso": { administrator: true },
  "GET /api/admin/audit": { administrator: true },
  "GET /api/admin/audit/actors": { administrator: true },
  "GET /api/admin/audit/export": { administrator: true },
  "GET /api/admin/plugins": { administrator: true },
  "GET /api/admin/update": { administrator: true },
  "POST /api/admin/update/check": { administrator: true, stepUp: "administration-settings" },
  "POST /api/admin/update/dismiss": { administrator: true, stepUp: "administration-settings" },
} as const satisfies Record<string, AccountAdminPolicy>;

function scope(key: string, policy: AccountAdminPolicy, instance: boolean): RegisteredMobileScope {
  const [method, route] = key.split(" ") as [DeviceRouteScope["methods"][number], string];
  const base = { credentials: "device", methods: [method], guests: { method, route } } as const;
  const device: DeviceRouteScope = instance
    ? { ...base, kind: "instance", minimum: "viewer" }
    : { ...base, kind: "account", minimum: method === "GET" ? "viewer" : "full", target: key === "GET /api/users/:id/avatar" ? { userParam: "id" } : "self" };
  return { credentials: "legacy", device, accountAdmin: policy };
}

// These exact legacy handlers supply checks that custom mobile routes must declare themselves.
// Instance routes use the browser's guest and administrator policy. Writes use its role check.
// Passkey and token IDs are looked up with the caller's account ID. Plugin disconnect passes
// the caller's account ID to the plugin, since its URL names the plugin, not the account.
export const accountAdminCompatibility = new Map([
  ...Object.entries(accountRoutes).map(([key, policy]) => [key, scope(key, policy, false)] as const),
  ...Object.entries(instanceRoutes).map(([key, policy]) => [key, scope(key, policy, true)] as const),
  ...operatorRoutes.map(
    (key) =>
      [
        key,
        scope(
          key,
          {
            administrator: true,
            operatorRequest: true,
            ...(key === "PATCH /api/admin/plugins/:id" && { stepUp: "administration-settings" }),
          },
          true,
        ),
      ] as const,
  ),
]);
