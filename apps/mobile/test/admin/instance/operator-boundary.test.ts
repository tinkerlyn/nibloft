import { expect, it, vi } from "vitest";
import { executeOperator, operatorRequest, operatorRoutes, type OperatorEnvironment, type OperatorRoute } from "../../../src/admin/instance/operator";
import { UncertainWrite } from "../../../src/admin/instance/writes";
import { ConnectionError } from "../../../src/connection/errors";
import type { RequestOptions } from "../../../src/connection/client";
import type { AccountRequest } from "../../../src/security/request";
import { withStepUp } from "../../../src/security/stepUp";

const token = "z".repeat(42) + "A";
const issuer = "https://nibloft.example";
const redirect = "https://nibloft.com/ipad/callback";
const ceremonyUrl = issuer + "/api/auth/mobile-step-up/request?flow=" + token;
const expiresAt = new Date(Date.now() + 300_000).toISOString();
const callback = `${redirect}?state=${token}&iss=${encodeURIComponent(issuer)}&code=${token}`;
const signal = () => new AbortController().signal;
const allFamilies = Object.fromEntries([...new Set(Object.values(operatorRoutes))].map((family) => [family, true]));

const bodies: Partial<Record<OperatorRoute, [object | undefined, string | undefined]>> = {
  "PUT /api/admin/mail": [{ provider: "resend", from: "a@example.test", resendKey: "k" }, undefined],
  "PUT /api/admin/sso": [{ label: "x" }, undefined],
  "PUT /api/admin/backups/schedule": [{ keep: 1 }, undefined],
  "PATCH /api/admin/plugins/:id": [{ values: { a: 1 } }, "plugin"],
  "PUT /api/admin/cover-search": [{ openverse: true }, undefined],
  "DELETE /api/admin/users/:id/2fa": [undefined, "user-1"],
};
const plan = (route: OperatorRoute) => operatorRequest(route, ...(bodies[route] ?? [undefined, undefined]));

function fixture(override: Partial<OperatorEnvironment> = {}, browserCallback = callback, startData: Record<string, unknown> = {}) {
  const calls: { path: string; options?: RequestOptions }[] = [];
  const execute = vi.fn(async (_options?: RequestOptions): Promise<unknown> => ({ ok: true }));
  const open = vi.fn(async () => browserCallback);
  const backupSends = vi.fn();
  const request = vi.fn(async (path: string, options?: RequestOptions) => {
    await options?.beforeSend?.();
    calls.push({ path, options });
    const data = path.endsWith("/step-up/start")
      ? { authorizationUrl: ceremonyUrl, expiresAt, effect: "Server summary.", ...startData }
      : path.endsWith("/step-up/exchange")
        ? { actionClass: "operator-request", expiresAt }
        : await execute(options);
    return { status: 200, notModified: false, data };
  });
  const environment: OperatorEnvironment = {
    online: () => true,
    admission: { requestStepUp: 1, families: allFamilies },
    request: request as AccountRequest,
    issuer,
    redirect,
    crypto: { randomToken: () => token, pkceChallenge: async () => token },
    elapsed: () => 0,
    withBrowser: (_signal, work) => work({ open, beginExchange: async () => true }),
    backup: async (_signal, beforeSend) => {
      beforeSend();
      backupSends();
      const result = await execute();
      return result !== undefined;
    },
    ...override,
  };
  const executions = () => calls.filter(({ path }) => !path.includes("/step-up/")).length + backupSends.mock.calls.length;
  return { environment, request, open, execute, executions, calls };
}

it.each(Object.keys(operatorRoutes) as OperatorRoute[])("lost reply on %s is reported as uncertain and never resent", async (route) => {
  const f = fixture();
  f.execute.mockRejectedValue(new ConnectionError("offline", { delivery: "unknown" }));
  await expect(executeOperator(f.environment, plan(route), async () => true, signal())).rejects.toBeInstanceOf(UncertainWrite);
  expect(f.execute).toHaveBeenCalledOnce();
});

it.each(Object.keys(operatorRoutes) as OperatorRoute[])("a 502 from a proxy after dispatch on %s is uncertain, not failed", async (route) => {
  const f = fixture();
  f.execute.mockRejectedValue(new ConnectionError("api_error", { status: 502 }));
  await expect(executeOperator(f.environment, plan(route), async () => true, signal())).rejects.toBeInstanceOf(UncertainWrite);
  expect(f.execute).toHaveBeenCalledOnce();
});

it("a plan cannot be executed twice, even concurrently", async () => {
  const f = fixture();
  const p = plan("POST /api/admin/sso/scim-token");
  const results = await Promise.allSettled([
    executeOperator(f.environment, p, async () => true, signal()),
    executeOperator(f.environment, p, async () => true, signal()),
  ]);
  expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  expect(f.executions()).toBe(1);
  await expect(executeOperator(f.environment, p, async () => true, signal())).rejects.toMatchObject({ code: "approval_used" });
  expect(f.executions()).toBe(1);
});

it("a lost reply on /exchange never dispatches the action", async () => {
  const f = fixture();
  const inner = f.environment.request;
  const exchangeOptions: (RequestOptions | undefined)[] = [];
  f.environment.request = (async (path: string, options?: RequestOptions) => {
    if (path.endsWith("/exchange")) {
      await options?.beforeSend?.();
      exchangeOptions.push(options);
      throw new ConnectionError("offline", { delivery: "unknown" });
    }
    return inner(path, options);
  }) as AccountRequest;
  const outcome = await executeOperator(f.environment, plan("POST /api/admin/settings/revoke-device-sessions"), async () => true, signal()).catch(
    (error: unknown) => error,
  );
  expect(exchangeOptions).toEqual([expect.objectContaining({ singleAttempt: true })]);
  expect(outcome).not.toBeInstanceOf(UncertainWrite);
  expect(f.execute).not.toHaveBeenCalled();
});

it.each([
  ["declined callback carrying a code", `${redirect}?state=${token}&iss=${encodeURIComponent(issuer)}&code=${token}&error=declined`, "authorization_failed"],
  ["another server's issuer", `${redirect}?state=${token}&iss=${encodeURIComponent("https://other.example")}&code=${token}`, "issuer_mismatch"],
  ["duplicate state", `${redirect}?state=${token}&state=${token}&iss=${encodeURIComponent(issuer)}&code=${token}`, "state_mismatch"],
  ["no callback (browser closed)", null, "cancelled"],
])("does not dispatch after a %s", async (_name, browserCallback, code) => {
  const f = fixture({}, browserCallback as string);
  await expect(executeOperator(f.environment, plan("DELETE /api/admin/users/:id/2fa"), async () => true, signal())).rejects.toMatchObject({ code });
  expect(f.execute).not.toHaveBeenCalled();
});

it.each([
  ["an extra query parameter", { authorizationUrl: ceremonyUrl + "&next=/x" }],
  ["the account step-up page", { authorizationUrl: issuer + "/oauth/mobile-step-up?flow=" + token }],
  ["another host", { authorizationUrl: "https://evil.example/api/auth/mobile-step-up/request?flow=" + token }],
  ["a summary with a bidi control", { effect: "Delete \u202eeverything" }],
  ["a summary with a line break", { effect: "Server summary.\nSecond line." }],
  ["a missing summary", { effect: undefined }],
  ["a blank summary", { effect: "   " }],
])("does not open the browser or dispatch for %s", async (_name, startData) => {
  const f = fixture({}, callback, startData);
  const review = vi.fn(async () => true);
  await expect(executeOperator(f.environment, plan("POST /api/admin/sso/scim-token"), review, signal())).rejects.toBeInstanceOf(ConnectionError);
  expect(f.open).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
});

it("maps the server's generic refusal after dispatch to approval_invalid and does not retry", async () => {
  const f = fixture();
  f.execute.mockRejectedValue(new ConnectionError("forbidden", { status: 403, serverCode: "step_up_required" }));
  await expect(executeOperator(f.environment, plan("PUT /api/admin/mail"), async () => true, signal())).rejects.toMatchObject({ code: "approval_invalid" });
  expect(f.execute).toHaveBeenCalledOnce();
});

it("a rejected access token at dispatch is not refreshed-and-resent and is not reported as success", async () => {
  const f = fixture();
  f.execute.mockRejectedValue(new ConnectionError("credential_rejected", { status: 401 }));
  const outcome = await executeOperator(f.environment, plan("POST /api/admin/backups/run"), async () => true, signal()).catch((error: unknown) => error);
  expect(outcome).toBeInstanceOf(ConnectionError);
  expect(f.execute).toHaveBeenCalledOnce();
  expect(f.calls.find(({ path }) => path === "/api/admin/backups/run")?.options?.singleAttempt).toBe(true);
});

it("abort while the browser is open: nothing is dispatched", async () => {
  const controller = new AbortController();
  const f = fixture({
    withBrowser: (_signal, work) =>
      work({
        open: async () => {
          controller.abort();
          return callback;
        },
        beginExchange: async () => true,
      }),
  });
  await expect(
    executeOperator(f.environment, plan("POST /api/admin/settings/revoke-device-sessions"), async () => true, controller.signal),
  ).rejects.toBeInstanceOf(ConnectionError);
  expect(f.calls.some(({ path }) => path.endsWith("/exchange"))).toBe(false);
  expect(f.execute).not.toHaveBeenCalled();
});

it("demotion between exchange and dispatch: server refusal ends the flow without uncertainty", async () => {
  const f = fixture();
  f.execute.mockRejectedValue(new ConnectionError("forbidden", { status: 403, serverCode: "forbidden" }));
  await expect(executeOperator(f.environment, plan("DELETE /api/admin/sso"), async () => true, signal())).rejects.toMatchObject({
    code: "forbidden",
    details: { status: 403, serverCode: "forbidden" },
  });
});

it("existing account step-up: start sends an object body without singleAttempt, page path unchanged", async () => {
  const calls: { path: string; options?: RequestOptions }[] = [];
  const request = (async (path: string, options?: RequestOptions) => {
    calls.push({ path, options });
    if (path.endsWith("/start"))
      return { status: 200, notModified: false, data: { authorizationUrl: issuer + "/oauth/mobile-step-up?flow=" + token, expiresAt } };
    if (path.endsWith("/exchange")) return { status: 200, notModified: false, data: { actionClass: "account-security", expiresAt } };
    return { status: 200, notModified: false, data: {} };
  }) as AccountRequest;
  const open = vi.fn(async () => callback);
  const action = vi.fn(async () => "done");
  await withStepUp(
    {
      force: true,
      issuer,
      redirect,
      request,
      crypto: { randomToken: () => token, pkceChallenge: async () => token },
      elapsed: () => 0,
      withBrowser: (_signal, work) => work({ open, beginExchange: async () => true }),
    },
    signal(),
    action,
  );
  expect(calls[0].options).toMatchObject({ method: "POST", body: { actionClass: "account-security", redirectUri: redirect, state: token } });
  expect(calls[0].options).not.toHaveProperty("jsonBody");
  expect(calls[0].options).not.toHaveProperty("singleAttempt");
  expect(calls[1].options).not.toHaveProperty("singleAttempt");
  expect(action).toHaveBeenCalledWith(expect.any(AbortSignal));
  expect(action.mock.calls[0]).toHaveLength(1);
});

it("consume rejects a second direct use of the same approval plan", () => {
  const request = plan("PUT /api/admin/mail");
  expect(request.consume()).toEqual(expect.any(String));
  expect(() => request.consume()).toThrow(expect.objectContaining({ code: "approval_used" }));
});
