import { expect, it, vi } from "vitest";
import { executeOperator, operatorRequest, operatorSupported, type OperatorEnvironment, type OperatorRoute } from "../../../src/admin/instance/operator";
import { UncertainWrite } from "../../../src/admin/instance/writes";
import { ConnectionError } from "../../../src/connection/errors";
import type { RequestOptions } from "../../../src/connection/client";
import { mobileDiscoverySchema } from "../../../src/reuse/contracts";
import type { AccountRequest } from "../../../src/security/request";

const token = "z".repeat(42) + "A";
const issuer = "https://nibloft.example";
const redirect = "https://nibloft.com/ipad/callback";
const ceremonyUrl = issuer + "/api/auth/mobile-step-up/request?flow=" + token;
const expiresAt = new Date(Date.now() + 300_000).toISOString();
const callback = `${redirect}?state=${token}&iss=${encodeURIComponent(issuer)}&code=${token}`;
const signal = () => new AbortController().signal;
const mail = { provider: "resend", from: "sender@example.test", resendKey: "test-key-not-for-display" };

function fixture(override: Partial<OperatorEnvironment> = {}) {
  const events: string[] = [];
  const response = vi.fn(async (_options: RequestOptions | undefined) => ({ ok: true }));
  const open = vi.fn(async () => {
    events.push("browser");
    return callback;
  });
  const request = vi.fn(async (path: string, options?: RequestOptions) => {
    await options?.beforeSend?.();
    const action = path.split("/").at(-1) ?? "";
    events.push(action);
    const data =
      action === "start"
        ? { authorizationUrl: ceremonyUrl, expiresAt, effect: "Replace the saved relay key." }
        : action === "exchange"
          ? { actionClass: "operator-request", expiresAt }
          : await response(options);
    return { status: 200, notModified: false, data };
  });
  const environment: OperatorEnvironment = {
    online: () => true,
    admission: { requestStepUp: 1, families: { mail: true } },
    request: request as AccountRequest,
    issuer,
    redirect,
    crypto: { randomToken: () => token, pkceChallenge: async () => token },
    elapsed: () => 0,
    withBrowser: (_signal, work) => work({ open, beginExchange: async () => true }),
    ...override,
  };
  return { environment, request, open, events, response };
}

it("does not decode unknown admission versions as support, and requires the per-family flag", () => {
  const base = {
    issuer,
    instanceId: "a".repeat(32),
    contractVersion: 1,
    minContractVersion: 1,
    version: "1",
    oauthMetadataUrl: issuer,
    sourceCodeUrl: issuer,
    branding: { name: "Nibloft", logoUrl: null },
    operations: {},
    pageTypes: { supported: [], creatable: [] },
  };
  expect(mobileDiscoverySchema.parse({ ...base, operatorAdmission: { requestStepUp: 2, families: { mail: true } } }).operatorAdmission).toBeUndefined();
  const admitted = mobileDiscoverySchema.parse({ ...base, operatorAdmission: { requestStepUp: 1, families: { mail: true, backupDownload: false } } });
  expect(operatorSupported(admitted.operatorAdmission, "mail")).toBe(true);
  expect(operatorSupported(admitted.operatorAdmission, "backupDownload")).toBe(false);
  expect(operatorSupported(admitted.operatorAdmission, "coverSearch")).toBe(false);
});

it.each([
  ["POST /api/admin/mail", mail, undefined],
  ["GET /api/admin/unsupported", undefined, undefined],
  ["PUT /api/admin/mail", undefined, undefined],
  ["GET /api/admin/backup", {}, undefined],
  ["PUT /api/admin/sso", mail, "extra-id"],
  ["DELETE /api/admin/users/:id/2fa", undefined, "a?admin=true"],
  ["DELETE /api/admin/users/:id/2fa", undefined, undefined],
  ["PATCH /api/admin/plugins/:id", { enabled: true }, "plugin"],
])("rejects unadmitted request shapes for %s", (route, body, target) => {
  expect(() => operatorRequest(route as OperatorRoute, body, target)).toThrow(expect.objectContaining({ code: "invalid_request" }));
});

it("freezes the original target and exact encoded body through local review and browser authorization", async () => {
  const { environment, request, events } = fixture();
  const body = { ...mail };
  const proposal = operatorRequest("PUT /api/admin/mail", body);
  const review = vi.fn(async (summary: string) => {
    expect(summary).toBe("Replace the saved relay key.");
    events.push("review");
    body.from = "changed@example.test";
    return true;
  });
  await expect(executeOperator(environment, proposal, review, signal())).resolves.toEqual({ ok: true });
  expect(events).toEqual(["start", "review", "browser", "exchange", "mail"]);
  const execution = request.mock.calls[2];
  expect(execution).toMatchObject(["/api/admin/mail", { method: "PUT", jsonBody: JSON.stringify(mail), singleAttempt: true }]);
  const start = request.mock.calls[0][1]?.jsonBody;
  expect(start).toContain(`"request":{"route":"PUT /api/admin/mail","body":${execution[1]?.jsonBody}}`);
  expect(() => proposal.proposalJson()).toThrow(expect.objectContaining({ code: "approval_used" }));
});

it("does not start an approval on an unsupported or offline server", async () => {
  const { environment, request } = fixture();
  const route = "PUT /api/admin/mail";
  await expect(executeOperator({ ...environment, admission: undefined }, operatorRequest(route, mail), async () => true, signal())).rejects.toMatchObject({
    code: "invalid_request",
  });
  await expect(executeOperator({ ...environment, online: () => false }, operatorRequest(route, mail), async () => true, signal())).rejects.toMatchObject({
    code: "offline",
  });
  expect(request).not.toHaveBeenCalled();
});

it("blocks dispatch if the network is lost after exchange", async () => {
  let online = true;
  const { environment, request, response } = fixture({ online: () => online });
  const original = environment.request;
  environment.request = async <T>(path: string, options?: RequestOptions) => {
    const result = await original<T>(path, options);
    if (path.endsWith("/exchange")) online = false;
    return result;
  };
  await expect(executeOperator(environment, operatorRequest("PUT /api/admin/mail", mail), async () => true, signal())).rejects.toMatchObject({
    code: "offline",
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(response).not.toHaveBeenCalled();
});

it("checks the network again immediately before the approved dispatch", async () => {
  let online = true;
  const { environment, response } = fixture({ online: () => online });
  const original = environment.request;
  environment.request = async <T>(path: string, options?: RequestOptions) => {
    if (path === "/api/admin/mail") online = false;
    return original<T>(path, options);
  };
  await expect(executeOperator(environment, operatorRequest("PUT /api/admin/mail", mail), async () => true, signal())).rejects.toMatchObject({
    code: "offline",
    details: { delivery: "unsent" },
  });
  expect(response).not.toHaveBeenCalled();
});

it("keeps dispatch and browser opening behind local review", async () => {
  const { environment, request, open } = fixture();
  const plan = operatorRequest("PUT /api/admin/mail", mail);
  await expect(executeOperator(environment, plan, async () => false, signal())).rejects.toMatchObject({ code: "approval_declined" });
  expect(open).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
  expect(() => plan.proposalJson()).toThrow(expect.objectContaining({ code: "approval_used" }));
});

it("fences an expired grant at actual dispatch as well as before exchange", async () => {
  let elapsed = 0;
  const { environment, response } = fixture({ elapsed: () => elapsed });
  const original = environment.request;
  environment.request = async <T>(path: string, options?: RequestOptions) => {
    if (path.endsWith("/mail")) elapsed = 300_001;
    return original<T>(path, options);
  };
  await expect(executeOperator(environment, operatorRequest("PUT /api/admin/mail", mail), async () => true, signal())).rejects.toMatchObject({
    code: "timeout",
    details: { delivery: "unsent" },
  });
  expect(response).not.toHaveBeenCalled();
});

it("does not execute after a mismatched callback state or exchanged class", async () => {
  const wrong = fixture({
    withBrowser: (_signal, run) =>
      run({
        open: async () => callback.replace(`state=${token}`, "state=unrelated"),
        beginExchange: async () => true,
      }),
  });
  await expect(executeOperator(wrong.environment, operatorRequest("PUT /api/admin/mail", mail), async () => true, signal())).rejects.toMatchObject({
    code: "state_mismatch",
  });
  expect(wrong.response).not.toHaveBeenCalled();

  const wrongClass = fixture();
  const request = wrongClass.environment.request;
  wrongClass.environment.request = async <T>(path: string, options?: RequestOptions) => {
    if (path.endsWith("/exchange")) return { status: 200, notModified: false, data: { actionClass: "administration-settings", expiresAt } as T };
    return request<T>(path, options);
  };
  await expect(executeOperator(wrongClass.environment, operatorRequest("PUT /api/admin/mail", mail), async () => true, signal())).rejects.toMatchObject({
    code: "authorization_failed",
  });
  expect(wrongClass.response).not.toHaveBeenCalled();
});

it("marks an ambiguous approved request for reconciliation without retrying", async () => {
  const { environment, response } = fixture();
  response.mockRejectedValueOnce(new ConnectionError("offline", { delivery: "unknown" }));
  await expect(executeOperator(environment, operatorRequest("PUT /api/admin/mail", mail), async () => true, signal())).rejects.toBeInstanceOf(UncertainWrite);
  expect(response).toHaveBeenCalledOnce();
});

it("strips untrusted refusal diagnostics and secret-shaped server codes", async () => {
  const { environment, response } = fixture();
  const secret = "removed_secret_value";
  response.mockRejectedValueOnce(new ConnectionError("api_error", { status: 413, importLimitMessage: secret, serverCode: secret }));
  const outcome = await executeOperator(environment, operatorRequest("PUT /api/admin/mail", mail), async () => true, signal()).catch((error: unknown) => error);
  expect(outcome).toMatchObject({ code: "api_error", details: { status: 413, serverCode: "request_error" } });
  expect(JSON.stringify(outcome)).not.toContain(secret);
  expect(JSON.stringify(outcome)).not.toContain("importLimitMessage");
});
