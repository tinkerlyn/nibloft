import { createHash, createHmac } from "node:crypto";
import { backupScheduleInput, coverSearchSettingsInput, mailSettingsInput, ssoSettingsInput, t, updatePluginInput } from "@nibloft/shared";
import { canonicalJson } from "@nibloft/surface";
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { DbLike } from "../../../db/index.js";
import { forbidden, HttpError, notFound, parseBody } from "../../../http.js";
import { secretKey } from "../../../secrets.js";
import type { MobilePrincipal } from "../../sessions/store.js";
import { backupRunEffect, backupScheduleEffect, cleanOperatorUrl, coverEffect, mailEffect, pluginEffect, ssoEffect } from "./operator-summary.js";

export const OPERATOR_REQUEST = "operator-request";

const routes = {
  "PUT /api/admin/mail": "mail",
  "PUT /api/admin/sso": "sso",
  "DELETE /api/admin/sso": "sso",
  "POST /api/admin/sso/scim-token": "scimToken",
  "DELETE /api/admin/sso/scim-token": "scimToken",
  "PUT /api/admin/backups/schedule": "backupSchedule",
  "POST /api/admin/backups/run": "backupRun",
  "GET /api/admin/backup": "backupDownload",
  "DELETE /api/admin/users/:id/2fa": "userTwoFactor",
  "POST /api/admin/settings/revoke-device-sessions": "deviceRevocation",
  "PATCH /api/admin/plugins/:id": "pluginSettings",
  "GET /api/admin/cover-search": "coverSearch",
  "PUT /api/admin/cover-search": "coverSearch",
} as const;

export type OperatorRoute = keyof typeof routes;
export const operatorRoutes = Object.keys(routes) as OperatorRoute[];
export const operatorRequestInput = z.strictObject({
  // Use registered route templates. The target ID is supplied separately for parameterized routes.
  route: z.enum(operatorRoutes),
  targetId: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .max(200)
    .optional(),
  body: z.json().optional(),
});
type OperatorRequest = z.infer<typeof operatorRequestInput>;

export const operatorAdmission = {
  requestStepUp: 1,
  families: { ...Object.fromEntries([...new Set(Object.values(routes))].map((family) => [family, true])), backupRestore: false },
} as const;

const empty = z.strictObject({});
const pluginInput = updatePluginInput.strict().required({ values: true });
const hasPluginValues = (body: unknown) => !!body && typeof body === "object" && Object.hasOwn(body, "values");

export function isOperatorRequest(req: FastifyRequest): boolean {
  const route = `${req.method} ${req.routeOptions.url}`;
  return Object.hasOwn(routes, route) && (route !== "PATCH /api/admin/plugins/:id" || hasPluginValues(req.body));
}

export function operatorStepUpRequired() {
  return new HttpError(403, "step_up_required", t("error.mobileStepUpRequired"), { actionClass: OPERATOR_REQUEST });
}

// The final HMAC binds this state and the submitted body. No credential material is copied into the flow.
function savedSettings(row: { config: string; secret: string | null; updated_at: number; scim_token_hash?: string | null } | undefined) {
  if (!row) return null;
  const { secret, ...config } = row;
  return { ...config, secretDigest: secret ? createHash("sha256").update(secret).digest("hex") : null };
}

function relevantState(req: FastifyRequest, db: DbLike, request: OperatorRequest) {
  switch (request.route) {
    case "PUT /api/admin/mail":
      return savedSettings(db.get(sql`SELECT config, secret, updated_at FROM mail_settings WHERE id = 'default'`));
    case "PUT /api/admin/backups/schedule":
    case "POST /api/admin/backups/run":
      return savedSettings(db.get(sql`SELECT config, secret, updated_at FROM backup_schedules WHERE id = 'default'`));
    case "PUT /api/admin/sso":
    case "DELETE /api/admin/sso":
    case "POST /api/admin/sso/scim-token":
    case "DELETE /api/admin/sso/scim-token": {
      const saved = savedSettings(db.get(sql`SELECT config, secret, updated_at, scim_token_hash FROM sso_settings WHERE id = 'default'`));
      return request.route === "PUT /api/admin/sso" ? { saved, strictLinking: !!req.server.config.ssoStrictLinking } : saved;
    }
    case "DELETE /api/admin/users/:id/2fa":
      return db.get(sql`SELECT email, name FROM users WHERE id = ${request.targetId}`) ?? null;
    case "PATCH /api/admin/plugins/:id":
      return db.get(sql`SELECT enabled, settings FROM plugins WHERE id = ${request.targetId}`) ?? null;
    default:
      return null;
  }
}

function digest(req: FastifyRequest, db: DbLike, request: OperatorRequest) {
  return createHmac("sha256", secretKey(req.server.config.appSecret, "nibloft-mobile-operator-request-v1"))
    .update(canonicalJson([request.route, request.targetId ?? null, request.body === undefined ? [] : [request.body], relevantState(req, db, request)]))
    .digest("hex");
}

export function describeOperatorRequest(req: FastifyRequest, db: DbLike, request: OperatorRequest, user: MobilePrincipal["user"]) {
  const { route, targetId, body } = request;
  if (route.includes(":id") !== (targetId !== undefined)) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  if (route.startsWith("GET ") && body !== undefined) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  if (
    route.startsWith("DELETE ") ||
    ["POST /api/admin/sso/scim-token", "POST /api/admin/backups/run", "POST /api/admin/settings/revoke-device-sessions"].includes(route)
  )
    parseBody(empty, body === undefined ? {} : body);
  const app = req.server;
  const effect = (() => {
    switch (route) {
      case "PUT /api/admin/mail":
        return mailEffect(parseBody(mailSettingsInput, body), app.mailer.get());
      case "PUT /api/admin/sso": {
        const input = parseBody(ssoSettingsInput, body);
        return ssoEffect({ ...input, linkByEmail: !app.config.ssoStrictLinking && input.linkByEmail }, app.sso.get());
      }
      case "DELETE /api/admin/sso": {
        const settings = app.sso.get();
        return settings
          ? `Disconnect the sign-in provider ${cleanOperatorUrl(settings.issuer)} and remove its provisioning token. This can end sessions.`
          : "Remove the instance's single sign-on configuration.";
      }
      case "POST /api/admin/sso/scim-token":
        return "Create an instance-wide provisioning token that can manage user and group records. This replaces any existing token.";
      case "DELETE /api/admin/sso/scim-token":
        return "Revoke the instance-wide provisioning token. Directory synchronization using that token will stop.";
      case "PUT /api/admin/backups/schedule":
        return backupScheduleEffect(parseBody(backupScheduleInput, body), app.backups.get());
      case "POST /api/admin/backups/run": {
        const schedule = app.backups.get();
        if (!schedule) throw new HttpError(400, "invalid_input", "Save a backup schedule before running a backup.");
        return backupRunEffect(schedule);
      }
      case "GET /api/admin/backup":
        return "Download a server backup containing private data and credentials to this device.";
      case "DELETE /api/admin/users/:id/2fa": {
        if (targetId === user.id) throw forbidden();
        const target = db.get<{ email: string; name: string }>(sql`SELECT email, name FROM users WHERE id = ${targetId}`);
        if (!target) throw notFound();
        return `Remove two-factor authentication and recovery codes from ${target.name} <${target.email}> (user ID ${targetId}). Their password can then sign them in on its own.`;
      }
      case "POST /api/admin/settings/revoke-device-sessions":
        return "Sign out all iPad devices across the instance, including this iPad, and cancel outstanding device sign-in approvals.";
      case "PATCH /api/admin/plugins/:id": {
        const input = parseBody(pluginInput, body);
        const plugin = app.plugins.adminList().find((entry) => entry.id === targetId);
        if (!plugin) throw notFound();
        const fields = Object.keys(input.values).sort();
        if (fields.some((key) => !plugin.settings.some((setting) => setting.key === key))) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
        return pluginEffect(plugin, input);
      }
      case "GET /api/admin/cover-search":
        return "View the instance's cover library settings and which provider keys are set.";
      case "PUT /api/admin/cover-search":
        return coverEffect(parseBody(coverSearchSettingsInput, body ?? {}));
    }
  })();
  return { effect: effect.replace(/[\p{Cc}\p{Cf}]/gu, "\uFFFD"), digest: digest(req, db, request) };
}

/** Consume atomically just before invoking the legacy handler. An unmatched request leaves the grant intact. */
export function consumeOperatorApproval(req: FastifyRequest, principal: MobilePrincipal) {
  const route = `${req.method} ${req.routeOptions.url}` as OperatorRoute;
  const input = operatorRequestInput.safeParse({ route, targetId: (req.params as { id?: string }).id, body: req.body });
  // Fastify does not parse a GET body, so reject body framing explicitly.
  const unexpectedBody = req.method === "GET" && (Number(req.headers["content-length"] ?? 0) !== 0 || req.headers["transfer-encoding"]);
  if (!input.success || unexpectedBody || Object.keys(req.query as object).length) throw operatorStepUpRequired();
  const result = req.server.db.transaction(
    (tx) => {
      const now = Date.now();
      const { sessionId, user } = principal;
      // The digest itself includes the route. Keep the explicit route match as a second check.
      // The mobile admission hook and legacy handler check the role. Admission also checks the session, and
      // revocation deletes its grants. Recheck both in the same statement that consumes the grant.
      return tx.run(sql`
      DELETE FROM mobile_step_up_grants
      WHERE session_id = ${sessionId} AND user_id = ${user.id} AND action_class = ${OPERATOR_REQUEST}
        AND request_route = ${route} AND request_digest = ${digest(req, tx, input.data)}
        AND authenticated_at <= ${now} AND expires_at > ${now}
        AND EXISTS (
          SELECT 1 FROM mobile_device_sessions s JOIN users u ON u.id = s.user_id
          WHERE s.id = ${sessionId} AND u.id = ${user.id} AND u.role = 'admin' AND NOT u.disabled
            AND s.revoked_at IS NULL AND s.expires_at > ${now} AND s.absolute_expires_at > ${now}
        )
    `);
    },
    { behavior: "immediate" },
  );
  if (!result.changes) throw operatorStepUpRequired();
}
