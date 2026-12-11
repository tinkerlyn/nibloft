import { ConnectionError } from "../../connection/errors";
import { assertActive } from "../../connection/http";
import type { MobileDiscovery } from "../../reuse/contracts";
import { withStepUp } from "../../security/stepUp";
import { UncertainWrite } from "./writes";

export const operatorRoutes = {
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

export type OperatorRoute = keyof typeof operatorRoutes;
export type OperatorFamily = (typeof operatorRoutes)[OperatorRoute];
export type OperatorAdmission = MobileDiscovery["operatorAdmission"];
export type OperatorReview = (summary: string, signal: AbortSignal) => Promise<boolean>;
type BackupDownload = (signal: AbortSignal, beforeSend: () => void) => Promise<boolean>;

const jsonRoutes: readonly OperatorRoute[] = [
  "PUT /api/admin/mail",
  "PUT /api/admin/sso",
  "PUT /api/admin/backups/schedule",
  "PATCH /api/admin/plugins/:id",
  "PUT /api/admin/cover-search",
];

export function operatorSupported(admission: OperatorAdmission, family: OperatorFamily) {
  return admission?.requestStepUp === 1 && admission.families[family] === true;
}

type Method = "GET" | "PUT" | "POST" | "PATCH" | "DELETE";

export function operatorRequest(route: OperatorRoute, body?: object, targetId?: string) {
  const [method, template] = route.split(" ") as [Method, string];
  if (
    !Object.hasOwn(operatorRoutes, route) ||
    template.includes(":id") !== (targetId !== undefined) ||
    (targetId !== undefined && !/^[A-Za-z0-9_-]{1,200}$/.test(targetId)) ||
    (body !== undefined) !== jsonRoutes.includes(route) ||
    (route === "PATCH /api/admin/plugins/:id" && (!body || !Object.hasOwn(body, "values")))
  ) {
    throw new ConnectionError("invalid_request", { delivery: "unsent" });
  }
  const path = targetId === undefined ? template : template.replace(":id", targetId);
  let jsonBody = body === undefined ? undefined : JSON.stringify(body);
  let available = true;
  return Object.freeze({
    route,
    method,
    path,
    proposalJson() {
      if (!available) throw new ConnectionError("approval_used");
      const head = JSON.stringify({ route, ...(targetId !== undefined && { targetId }) });
      return jsonBody === undefined ? head : `${head.slice(0, -1)},"body":${jsonBody}}`;
    },
    consume() {
      if (!available) throw new ConnectionError("approval_used");
      const bytes = jsonBody;
      this.clear();
      return bytes;
    },
    clear() {
      available = false;
      jsonBody = undefined;
    },
  });
}

export type OperatorRequest = ReturnType<typeof operatorRequest>;
export type OperatorEnvironment = Omit<Parameters<typeof withStepUp>[0], "operator" | "force" | "actionClass"> & {
  online: () => boolean;
  admission: OperatorAdmission;
  prepareDispatch?: (signal: AbortSignal) => Promise<OperatorAdmission>;
  currentAdmission?: () => OperatorAdmission;
  backup?: BackupDownload;
};

export async function executeOperator(environment: OperatorEnvironment, plan: OperatorRequest, review: OperatorReview, signal: AbortSignal): Promise<unknown> {
  const requireOnline = () => {
    assertActive(signal);
    if (!environment.online()) throw new ConnectionError("offline", { delivery: "unsent" });
  };
  let attempted = false;
  const family = operatorRoutes[plan.route];
  const requireAdmission = (admission: OperatorAdmission) => {
    if (!operatorSupported(admission, family)) throw new ConnectionError("invalid_request", { delivery: "unsent" });
  };
  try {
    requireOnline();
    requireAdmission(environment.admission);
    return await withStepUp({ ...environment, operator: { proposalJson: plan.proposalJson, review } }, signal, async (attempt, checkDeadline) => {
      const admission = environment.prepareDispatch ? await environment.prepareDispatch(attempt) : environment.admission;
      requireOnline();
      checkDeadline?.();
      requireAdmission(admission);
      const jsonBody = plan.consume();
      const beforeSend = () => {
        requireOnline();
        checkDeadline?.();
        requireAdmission(environment.currentAdmission ? environment.currentAdmission() : admission);
        attempted = true;
      };
      if (plan.route === "GET /api/admin/backup") {
        if (!environment.backup) throw new ConnectionError("invalid_request", { delivery: "unsent" });
        return environment.backup(attempt, beforeSend);
      }
      const result = await environment.request(plan.path, { method: plan.method, jsonBody, singleAttempt: true, signal: attempt, beforeSend });
      if (result.notModified || result.data === undefined) throw new ConnectionError("malformed", { status: result.status });
      return result.data;
    });
  } catch (error) {
    if (error instanceof ConnectionError && attempted && error.details.serverCode === "step_up_required") {
      // The server intentionally gives the same answer for a spent grant and a changed digest.
      throw new ConnectionError("approval_invalid");
    }
    if (
      attempted &&
      (!(error instanceof ConnectionError) ||
        (error.details.delivery !== "unsent" &&
          (error.details.delivery === "unknown" ||
            ["offline", "timeout", "cancelled", "malformed", "captive_portal", "redirect_blocked", "response_too_large"].includes(error.code) ||
            (error.details.status ?? 0) >= 500)))
    ) {
      throw new UncertainWrite();
    }
    if (error instanceof ConnectionError) {
      const { status, serverCode, delivery, actionClass } = error.details;
      const reason = serverCode && (publicOperatorErrors.has(serverCode) ? serverCode : "request_error");
      throw new ConnectionError(error.code, { status, serverCode: reason, delivery, actionClass });
    }
    throw new ConnectionError("api_error");
  } finally {
    plan.clear();
  }
}

// Only contract codes and transport metadata can reach an operator notice.
const publicOperatorErrors = new Set([
  "invalid_input",
  "not_found",
  "forbidden",
  "mobile_route_not_allowed",
  "session_revoked",
  "session_expired",
  "step_up_required",
]);

export type OperatorAccess = {
  admission: OperatorAdmission;
  execute(plan: OperatorRequest, review: OperatorReview, signal: AbortSignal): Promise<unknown>;
};

export function operatorAccess(environment: OperatorEnvironment): OperatorAccess {
  return {
    admission: environment.admission,
    execute: (plan, review, signal) => executeOperator(environment, plan, review, signal),
  };
}
