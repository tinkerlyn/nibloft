import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { devicePolicy, type RegisteredMobileScope } from "../src/mobile/access/registry.js";
import { guestRefused } from "../src/guests.js";
import { admittedAccountAdmin, inventory, supplementalInventory } from "./account-admin-inventory.js";
import { admittedContent, contentInventory } from "./content-admin-inventory.js";
import { pushInventory } from "./mobile-push-inventory.js";
import { personalInventory } from "./mobile-personal-inventory.js";
import { makeApp } from "./helpers.js";
import { spaceAdminInventory } from "./mobile-space-admin-inventory.js";
import { sharingInventory } from "./mobile-sharing-inventory.js";
import { newSurfaceRoutes } from "./fixtures/mobile-surfaces.js";

const routes = vi.hoisted(() => new Set<string>());
vi.mock("fastify", async (importOriginal) => {
  const fastify = await importOriginal<typeof import("fastify")>();
  return {
    ...fastify,
    default: (options: Parameters<typeof fastify.default>[0]) => {
      const app = fastify.default(options);
      app.addHook("onRoute", (route) => {
        for (const method of [route.method].flat()) routes.add(`${method} ${route.url}`);
      });
      return app;
    },
  };
});

const browserRoles = new Map([
  ["DELETE /api/auth/me", "Account and password"],
  ["POST /api/auth/confirm-email", "Account and confirmation link"],
  ["POST /api/auth/login", "Password"],
  ["POST /api/auth/login/2fa", "Browser challenge and code"],
  ["POST /api/auth/login/passkey/options", "Public"],
  ["POST /api/auth/login/passkey", "Browser challenge and passkey"],
  ["POST /api/auth/logout", "Browser cookie if present"],
  ["POST /api/auth/forgot", "Public"],
  ["GET /api/auth/reset/:token", "Reset link"],
  ["POST /api/auth/reset", "Reset link"],
  ["GET /api/auth/sso/start", "Public"],
  ["GET /api/auth/sso/callback", "SSO browser challenge and IdP"],
  ["GET /api/auth/sso/link", "Browser cookie"],
  ["HEAD /api/auth/sso/link", "Browser cookie"],
  ["POST /api/auth/sso/link/start", "Local browser cookie and password"],
  ["POST /api/auth/sso/link/confirm", "Local browser cookie and link review"],
  ["GET /api/auth/sso/mailbox", "Browser cookie"],
  ["POST /api/auth/sso/mailbox/start", "Browser cookie of an account with an SSO identity"],
  ["OPTIONS /api/oauth/*", "Public"],
  ["POST /api/oauth/register", "Public client"],
  ["POST /api/oauth/token", "OAuth grant"],
  ["POST /api/oauth/revoke", "OAuth token"],
  ["OPTIONS /mcp", "Public"],
  ["GET /mcp", "None"],
  ["POST /mcp", "Agent token"],
  ["DELETE /mcp", "None"],
  ["POST /api/mobile/v1/sessions/authorize", "Browser cookie"],
  ["POST /api/mobile/v1/sessions/password", "Password"],
  ["POST /api/mobile/v1/sessions/password/two-factor", "Password challenge and code"],
  ["POST /api/mobile/v1/account/step-up/browser", "Browser flow and fresh cookie for approval"],
  ["GET /api/capture/target", "Member or administrator"],
  ["PUT /api/capture/target", "Member or administrator"],
  ["GET /api/inbox/target", "Member or administrator"],
  ["PUT /api/inbox/target", "Member or administrator"],
  ["GET /api/plugins", "Public"],
  ["GET /api/plugins/:id/client.js", "Public"],
  ["GET /api/plugins/:id/assets/*", "Public"],
  ["ALL /api/plugins/:id/*", "Plugin policy"],
]);

// This namespace is public content, browser session actions and a signed server webhook.
const feedbackRoutes = new Set([
  "GET /session", "GET /return", "GET /readiness", "GET /posts", "GET /roadmap", "GET /posts/:id", "GET /posts/:id/comments",
  "GET /posts/:id/state", "PUT /posts/:id/vote", "DELETE /posts/:id/vote", "PUT /posts/:id/follow", "DELETE /posts/:id/follow",
  "GET /following", "POST /posts/:id/comments", "POST /attachments", "GET /attachments/:id", "POST /submissions", "GET /submissions",
  "GET /submissions/:id", "POST /submissions/:id/retry", "GET /preferences", "PATCH /preferences", "PATCH /notifications/:id", "POST /notifications/read-all",
  "GET /notifications", "POST /webhook", "OPTIONS /*",
].flatMap((route) => {
  const [method, suffix] = route.split(" ");
  const path = `/api/feedback/v1${suffix}`;
  return method === "GET" ? [`GET ${path}`, `HEAD ${path}`] : [`${method} ${path}`];
}));

const assetRoutes = new Set([
  "GET /api/mobile/v1/assets/download",
  "HEAD /api/mobile/v1/assets/download",
  "GET /api/mobile/v1/assets/manifest",
  "POST /api/mobile/v1/assets/manifest",
  "GET /api/mobile/v1/assets/uploads",
  "POST /api/mobile/v1/assets/uploads",
  "PATCH /api/mobile/v1/assets/uploads",
  "POST /api/mobile/v1/assets/uploads/finalize",
  "GET /api/mobile/v1/covers/sources",
  "GET /api/mobile/v1/covers/search",
  "POST /api/mobile/v1/covers/photo",
  "POST /api/mobile/v1/covers/upload",
  "GET /api/mobile/v1/icons",
  "GET /api/mobile/v1/icons/image",
  "HEAD /api/mobile/v1/icons/image",
]);

function expectedBrowserRole(row: (typeof inventory)[number]) {
  if (row.url.startsWith("/api/admin/")) return "Administrator";
  if (row.url.startsWith("/api/scim/")) return "SCIM token";
  if (row.url.startsWith("/api/invitations/")) return "Invitation link";
  return browserRoles.get(row.key) ?? "Account";
}

function accountRole(row: (typeof inventory)[number], entry: RegisteredMobileScope) {
  if (row.url.includes("/v1/account") || row.url.endsWith("/sessions/current")) return "Device";
  if (entry.credentials === "legacy" && entry.accountAdmin?.administrator) return "Administrator";
  if (row.url === "/api/branding" || row.url === "/api/branding/logo") return "Public";
  const guests = devicePolicy(entry)?.guests;
  return guests && guestRefused(guests.method, guests.route) ? "Member or administrator" : "Account";
}

function assertAccountRow(row: (typeof inventory)[number], entry?: RegisteredMobileScope) {
  if (!row.admitted) {
    expect(devicePolicy(entry), row.key).toBeUndefined();
    expect(row.role, row.key).toBe(expectedBrowserRole(row));
    expect(row.online, row.key).toBe("—");
    expect(row.reason, row.key).toBeTruthy();
    return;
  }
  expect(devicePolicy(entry), row.key).toBeDefined();
  expect(row.role, row.key).toBe(accountRole(row, entry!));
  const queueable = new Set(["PUT /api/auth/me/sidebar", "PUT /api/account/email"]);
  const online = queueable.has(row.key) ? "No" : row.key === "PATCH /api/auth/me" ? "Mixed" : "Yes";
  expect(row.online, row.key).toBe(online);
}

it("accounts for every registered route with a device owner or a legacy reason", async () => {
  const webDir = mkdtempSync(path.join(os.tmpdir(), "nibloft-inventory-web-"));
  const assets = path.join(webDir, "assets");
  mkdirSync(assets);
  writeFileSync(path.join(webDir, "index.html"), "<html></html>");
  writeFileSync(path.join(assets, "inventory-fixture.js"), "");
  routes.clear();
  const app = await makeApp(undefined, { WEB_DIR: webDir, FEEDBACK_ENABLED: "true", FEEDBACK_QUACKBACK_ORIGIN: "https://feedback.example.test",
    FEEDBACK_BRIDGE_SECRET: "native-inventory-bridge-not-a-secret", FEEDBACK_IDENTITY_SECRET: "native-inventory-identity-not-secret" });
  try {
    await app.ready();
    expect(routes.size).toBeGreaterThan(450);
    const libraryInventory = ["GET /api/mobile/v1/library/saved-searches", "POST /api/mobile/v1/library/links"].map((key) => ({
      key,
      owner: "Library",
      role: "Device",
      online: "Yes",
      reason: "Account-scoped Library reads",
    }));
    const supplemental = new Map([...supplementalInventory, ...personalInventory, ...pushInventory, ...libraryInventory].map((row) => [row.key, row]));
    const surfaces = new Set(newSurfaceRoutes.map(({ key }) => key));
    const spaceAdmin = new Map(spaceAdminInventory.map((row) => [row.key, row]));
    for (const key of spaceAdmin.keys()) expect(routes.has(key), key).toBe(true);
    const sharing = new Map(sharingInventory.map((row) => [row.key, row]));
    const exact = new Map(inventory.filter((row) => row.method !== "ALL").map((row) => [row.key, row]));
    const anyMethod = new Map(inventory.filter((row) => row.method === "ALL").map((row) => [row.url, row]));
    expect(exact.size + anyMethod.size).toBe(inventory.length);
    expect(supplemental.size).toBe(supplementalInventory.length + personalInventory.length + pushInventory.length + libraryInventory.length);
    expect([...exact.keys(), ...supplemental.keys(), ...assetRoutes, ...feedbackRoutes].filter((key) => !routes.has(key))).toEqual([]);
    expect([...exact.keys()].filter((key) => supplemental.has(key))).toEqual([]);
    expect([...anyMethod.keys()].filter((url) => ![...routes].some((key) => key.slice(key.indexOf(" ") + 1) === url))).toEqual([]);
    const generated = new Set(["GET /assets/inventory-fixture.js", "HEAD /assets/inventory-fixture.js"]);
    expect([...generated].filter((key) => !routes.has(key))).toEqual([]);
    for (const row of contentInventory) expect(routes.has(row.browser), row.browser).toBe(true);
    for (const key of admittedContent) expect(routes.has(key), key).toBe(true);
    const missing: string[] = [];
    for (const key of routes) {
      const url = key.slice(key.indexOf(" ") + 1);
      const entry = app.mobileScopes.get(key);
      const account = exact.get(key) ?? anyMethod.get(url);
      const other = supplemental.get(key);
      if (admittedContent.has(key)) {
        expect(account, key).toBeUndefined();
        expect(devicePolicy(entry), key).toBeDefined();
      } else if (spaceAdmin.has(key)) {
        const mode = spaceAdmin.get(key)!.mode;
        expect(!!devicePolicy(entry), key).toBe(mode === "Device");
        if (mode === "Device") {
          const credentials = key === "GET /api/workspaces/:id/member-lookup" ? "device" : "legacy";
          expect(entry?.credentials, key).toBe(credentials);
        }
      } else if (account) {
        expect(other, key).toBeUndefined();
        assertAccountRow(account, entry);
      } else if (sharing.get(key)?.admitted) {
        expect(devicePolicy(entry), key).toBeDefined();
      } else if (generated.has(key) || feedbackRoutes.has(key)) {
        expect(entry, key).toBeUndefined();
      } else if (surfaces.has(key) || assetRoutes.has(key)) {
        expect(other, key).toBeUndefined();
        expect(entry?.credentials, key).toBe("device");
      } else if (!other) {
        missing.push(key);
      } else if (other.owner === "Outside device scope") {
        expect(devicePolicy(entry), key).toBeUndefined();
        expect(entry?.credentials, key).not.toBe("public");
        expect(other.role, key).toBe("Legacy route policy");
        expect(other.online, key).toBe("—");
        expect(other.reason, key).toBeTruthy();
      } else if (other.owner === "Team draft recovery") {
        expect(other.role, key).toBe("Member device");
        expect(other.online, key).toBe("Yes");
        expect(entry, key).toEqual({ credentials: "device", methods: ["POST"], minimum: "editor", guests: false, kind: "account", target: "self" });
      } else if (other.owner === "Team directory") {
        expect(other.role, key).toBe("Member device");
        expect(other.online, key).toBe("Yes");
        expect(entry, key).toEqual({ credentials: "device", methods: ["GET"], minimum: "viewer", guests: false, kind: "team", param: "teamId" });
      } else if (other.owner === "Team invitations" || other.owner === "Team discovery") {
        const method = key.startsWith("GET ") ? "GET" : "POST";
        expect(other.role, key).toBe("Member device");
        expect(other.online, key).toBe("Yes");
        expect(entry, key).toEqual({ credentials: "device", methods: [method], minimum: method === "GET" ? "viewer" : "editor", guests: false, kind: "account", target: "self" });
      } else if (other.owner === "Client policy") {
        expect(other.role, key).toBe("Member device");
        expect(other.online, key).toBe("Yes");
        expect(other.reason, key).toBeTruthy();
        const resource = key === "GET /api/mobile/v1/account/policy"
          ? { kind: "account", target: "self" }
          : { kind: "space", param: "workspaceId" };
        expect(entry, key).toMatchObject({ credentials: "device", methods: ["GET"], minimum: "viewer", guests: false, ...resource });
      } else {
        const owner =
          entry?.credentials === "public"
            ? "Discovery"
            : url === "/api/capabilities"
              ? "Access"
              : url.startsWith("/api/mobile/v1/catalog/")
                ? "Catalog"
                : url.startsWith("/api/mobile/v1/commands")
                  ? "Commands"
                  : url.startsWith("/api/mobile/v1/annotations")
                    ? "Annotations"
                    : url.startsWith("/api/mobile/v1/documents/")
                      ? "Documents"
                      : url.startsWith("/api/mobile/v1/database/")
                        ? "Database"
                        : url.startsWith("/api/mobile/v1/personal/")
                          ? "Personal"
                          : url.startsWith("/api/mobile/v1/push/")
                            ? "Push"
                            : url.startsWith("/api/mobile/v1/library/")
                              ? "Library"
                              : url === "/api/mobile/v1/actions/revisions"
                                ? "Actions"
                                : undefined;
        expect(entry?.credentials === "public" || devicePolicy(entry) !== undefined, key).toBe(true);
        expect(other.owner, key).toBe(owner);
        expect(other.role, key).toBe(owner === "Discovery" ? "Public" : owner === "Access" ? "Account" : "Device");
        const queueable = [
          "POST /api/mobile/v1/commands",
          "POST /api/mobile/v1/documents/updates",
          "POST /api/mobile/v1/annotations",
          "POST /api/mobile/v1/annotations/batch",
        ];
        expect(other.online, key).toBe(queueable.includes(key) ? "No" : (personalInventory.find((route) => route.key === key)?.online ?? "Yes"));
      }
    }
    expect(missing.sort()).toEqual([]);
  } finally {
    await app.close();
    app.db.$client.close();
    removeTestTempDirSync(webDir);
  }
});

const requiredStepUp = {
  "account-security": [
    "DELETE /api/auth/passkeys/:id",
    "DELETE /api/mobile/v1/account/browser-sessions/:id",
    "DELETE /api/mobile/v1/sessions/:id",
    "DELETE /api/plugins/accounts/:id",
    "DELETE /api/tokens/:id",
    "PATCH /api/auth/passkeys/:id",
    "POST /api/auth/2fa/disable",
    "POST /api/auth/2fa/enable",
    "POST /api/auth/2fa/recovery-codes",
    "POST /api/auth/2fa/setup",
    "POST /api/auth/logout-everywhere",
    "POST /api/auth/passkeys",
    "POST /api/auth/passkeys/options",
    "POST /api/mobile/v1/account/end-other-sessions",
    "POST /api/oauth/authorize",
    "POST /api/tokens",
  ],
  "account-deletion": ["DELETE /api/mobile/v1/account"],
  "administration-users": ["DELETE /api/admin/invitations/:id", "PATCH /api/admin/users/:id", "POST /api/admin/invitations"],
  "administration-settings": [
    "DELETE /api/admin/backups/schedule",
    "DELETE /api/admin/branding/logo",
    "DELETE /api/admin/mail",
    "PATCH /api/admin/plugins/:id",
    "POST /api/admin/branding/logo",
    "POST /api/admin/mail/test",
    "POST /api/admin/update/check",
    "POST /api/admin/update/dismiss",
    "PUT /api/admin/settings",
  ],
} as const;

it("pins the class and one-request step-up policies independently of snapshots", async () => {
  const app = await makeApp();
  try {
    const expected = new Map<string, string>(Object.entries(requiredStepUp).flatMap(([actionClass, keys]) => keys.map((key) => [key, actionClass])));
    const docs = new Map(admittedAccountAdmin.filter((row) => row.stepUp !== "No").map((row) => [row.key, row.stepUp]));
    const registry = new Map(
      [...app.mobileScopes].flatMap(([key, entry]) => {
        const actionClass =
          entry.credentials === "legacy" ? entry.accountAdmin?.stepUp : entry.credentials === "device" && entry.kind === "account" ? entry.stepUp : undefined;
        return actionClass ? [[key, actionClass]] : [];
      }),
    );
    const requestRoutes = new Set([
      "DELETE /api/admin/sso",
      "DELETE /api/admin/sso/scim-token",
      "DELETE /api/admin/users/:id/2fa",
      "GET /api/admin/backup",
      "GET /api/admin/cover-search",
      "PATCH /api/admin/plugins/:id",
      "POST /api/admin/backups/run",
      "POST /api/admin/settings/revoke-device-sessions",
      "POST /api/admin/sso/scim-token",
      "PUT /api/admin/backups/schedule",
      "PUT /api/admin/cover-search",
      "PUT /api/admin/mail",
      "PUT /api/admin/sso",
    ]);
    const registeredRequestRoutes = new Set(
      [...app.mobileScopes].flatMap(([key, entry]) => entry.credentials === "legacy" && entry.accountAdmin?.operatorRequest ? [key] : []),
    );
    expect(registeredRequestRoutes).toEqual(requestRoutes);
    expect(expected.size).toBe(29);
    expect(registry).toEqual(expected);
    for (const key of requestRoutes) {
      if (!expected.has(key)) expected.set(key, "operator-request");
    }
    expect(docs).toEqual(expected);
  } finally {
    await app.close();
    app.db.$client.close();
  }
});
